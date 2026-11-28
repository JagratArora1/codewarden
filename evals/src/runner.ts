import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  anthropicTriageClient,
  parseUnifiedDiff,
  triageFindings,
  type CreateMessage,
  type Effort,
  type ReviewContext,
  type ScannerRunner,
  type Severity,
  type TriageClient,
} from '@codewarden/core';
import type { EvalCase } from './dataset.js';
import { checkFix, type FixCheckResult } from './fix-check.js';
import { scoreTriage, type TriageScores } from './metrics.js';

/**
 * The eval runner (task 3.5): triages each labelled case with codewarden's own
 * `triageFindings`, on the case's pinned checkout or diff tree, and scores "kept as real" (the
 * policy left the finding shown) against the label. The model is reached only through `create`:
 * replay recordings by default, the API with `--live`.
 */

export interface CaseResult {
  readonly id: string;
  readonly category: string;
  readonly actual: boolean;
  /** Kept as real: triaged and shown. Untriaged findings count as kept (they reach the PR). */
  readonly predicted: boolean;
  readonly status: string;
  /** The model's verdict, when it answered. */
  readonly verdict: string | undefined;
  readonly severity: Severity | undefined;
  /** The final answer was a refusal (after any server-side fallback). */
  readonly refused: boolean;
  /** The review it belongs to: one pinned app or one diff. */
  readonly review: string;
  /** The deterministic fix check, for cases with a `fixCheck` whose verdict carried a patch. */
  readonly fix: FixCheckResult | undefined;
  readonly costUsd: number;
  readonly latencyMs: number | undefined;
}

export interface EvalRun {
  readonly model: string;
  readonly effort: Effort;
  readonly results: readonly CaseResult[];
  readonly overall: TriageScores;
  readonly byCategory: Readonly<Record<string, TriageScores>>;
  readonly costUsd: number;
  readonly calls: number;
}

interface RunSettings {
  readonly cases: readonly EvalCase[];
  readonly model: string;
  readonly effort: Effort;
  /** The dataset directory (diff trees live under it). */
  readonly datasetDir: string;
  /** Where `npm run eval:fetch` put the pinned checkouts. */
  readonly sourcesRoot: string;
  /** Per-root budget cap, so a run can't overspend by accident. Default 5 USD. */
  readonly budgetUsd?: number;
  /** Re-runs scanners for `scanner-clears` fix checks; without it they are not applicable. */
  readonly fixRunner?: ScannerRunner;
}

/**
 * The model is reached through a `TriageClient` (any provider, D77), or through an Anthropic
 * `create` function (replay, recording or live), which is wrapped in `anthropicTriageClient`.
 */
export type RunOptions = RunSettings &
  (
    | { readonly client: TriageClient; readonly create?: undefined }
    | { readonly create: CreateMessage; readonly client?: undefined }
  );

function clientOf(options: RunOptions): TriageClient {
  if (options.client !== undefined) return options.client;
  return anthropicTriageClient(options.create);
}

interface Group {
  readonly key: string;
  readonly root: string;
  readonly context: () => Promise<ReviewContext>;
  readonly cases: EvalCase[];
}

function groupByRoot(options: RunOptions): Group[] {
  const groups = new Map<string, Group>();
  for (const evalCase of options.cases) {
    const { source } = evalCase;
    const key = source.kind === 'pinned-app' ? `app:${source.repo}` : `diff:${source.root}`;
    let group = groups.get(key);
    if (group === undefined) {
      if (source.kind === 'pinned-app') {
        group = {
          key,
          root: resolve(options.sourcesRoot, source.repo),
          context: () => Promise.resolve({ mode: 'repository', changedFiles: [] }),
          cases: [],
        };
      } else {
        group = {
          key,
          root: resolve(options.datasetDir, source.root),
          context: async () => {
            const diff = parseUnifiedDiff(
              await readFile(join(options.datasetDir, source.file), 'utf8'),
            );
            return {
              mode: 'pull-request',
              changedFiles: diff.files.flatMap((file) =>
                file.newPath === undefined
                  ? []
                  : [{ path: file.newPath, addedLines: file.addedLines }],
              ),
            };
          },
          cases: [],
        };
      }
      groups.set(key, group);
    }
    group.cases.push(evalCase);
  }
  return [...groups.values()];
}

export async function runEval(options: RunOptions): Promise<EvalRun> {
  const results: CaseResult[] = [];
  let costUsd = 0;
  let calls = 0;
  const client = clientOf(options);
  for (const group of groupByRoot(options)) {
    const run = await triageFindings(
      group.cases.map((evalCase) => evalCase.finding),
      {
        client,
        model: options.model,
        effort: options.effort,
        root: group.root,
        reviewContext: await group.context(),
        maxFindings: group.cases.length,
        budgetUsd: options.budgetUsd ?? 5,
      },
    );
    costUsd += run.costUsd;
    calls += run.calls;
    for (const [index, result] of run.results.entries()) {
      const evalCase = group.cases[index];
      if (evalCase === undefined) continue;
      const patch = result.outcome?.verdict.fix?.patch;
      const fix =
        evalCase.fixCheck === undefined || patch === undefined
          ? undefined
          : await checkFix(
              { check: evalCase.fixCheck, finding: evalCase.finding, patch, root: group.root },
              options.fixRunner === undefined ? {} : { runner: options.fixRunner },
            );
      results.push({
        id: evalCase.id,
        category: evalCase.finding.category,
        actual: evalCase.label.isRealVulnerability,
        predicted: result.outcome === undefined || result.outcome.visibility === 'shown',
        status: result.status,
        verdict: result.outcome?.verdict.verdict,
        severity: result.outcome?.verdict.severity,
        refused: result.meta?.stopReason === 'refusal',
        review: group.key,
        costUsd: result.cost?.usd ?? 0,
        latencyMs: result.meta?.latencyMs,
        fix,
      });
    }
  }
  const categories = [...new Set(results.map((result) => result.category))].sort();
  return {
    model: options.model,
    effort: options.effort,
    results,
    overall: scoreTriage(results),
    byCategory: Object.fromEntries(
      categories.map((category) => [
        category,
        scoreTriage(results.filter((result) => result.category === category)),
      ]),
    ),
    costUsd,
    calls,
  };
}
