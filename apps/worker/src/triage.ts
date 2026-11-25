import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createMessageFromEnvironment,
  hasAnthropicCredentials,
  loadCoreConfig,
  triageFindings,
  type CreateMessage,
  type Env,
  type TriageRunOptions,
} from '@codewarden/core';
import type { ReviewRequest } from '@codewarden/github-app';
import { WORKSPACE_LAYOUT, type TriageResult } from './review-contract.js';
import { readStoredReport } from './scan.js';

/** Triage results for `postReview` (task 4.7), next to the report in the workspace. */
export const TRIAGE_FILE = 'triage.json';

export interface TriageDeps {
  /** Anthropic credentials and the core config (model, effort, limits) come from here. */
  readonly env: Env;
  /** Default: the Anthropic SDK client with credentials from `env`. */
  readonly createMessage?: CreateMessage;
  readonly logger?: TriageRunOptions['logger'];
}

/** The API answered no finding at all (overloaded, down); Temporal retries the activity. */
export class TriageUnavailableError extends Error {
  constructor() {
    super('the triage model was unavailable for every finding');
    this.name = 'TriageUnavailableError';
  }
}

/**
 * Triage activity (task 4.6): Claude triage of the scan report, with secrets redacted from every
 * code window. Without Anthropic credentials (the v0.1 trial, D38) it records `skipped` and the
 * review posts unreviewed findings.
 */
export async function triagePullRequest(
  input: { readonly request: ReviewRequest; readonly workspace: string; readonly reportId: string },
  deps: TriageDeps,
): Promise<TriageResult> {
  const { report, secrets } = await readStoredReport(input.workspace, input.reportId);
  const out = join(input.workspace, TRIAGE_FILE);
  if (!hasAnthropicCredentials(deps.env)) {
    await writeFile(out, JSON.stringify({ status: 'skipped', reason: 'no-credentials' }), 'utf8');
    return { status: 'skipped', triagedCount: 0, costUsd: 0, budgetExhausted: false };
  }

  const core = loadCoreConfig(deps.env);
  const run = await triageFindings(report.findings, {
    create: deps.createMessage ?? createMessageFromEnvironment(),
    model: core.triage.model,
    effort: core.triage.effort,
    root: join(input.workspace, WORKSPACE_LAYOUT.head),
    reviewContext: { mode: 'pull-request', changedFiles: report.changedFiles },
    knownSecrets: secrets,
    maxFindings: core.limits.maxFindingsPerPr,
    budgetUsd: core.limits.maxCostUsdPerPr,
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
  });
  const answered = run.results.filter(
    (result) => result.status === 'triaged' || result.status === 'needs-human',
  );
  if (answered.length === 0 && run.results.some((r) => r.status === 'skipped-unavailable')) {
    throw new TriageUnavailableError();
  }
  await writeFile(
    out,
    JSON.stringify({
      status: 'run',
      model: core.triage.model,
      effort: core.triage.effort,
      promptVersion: run.promptVersion,
      calls: run.calls,
      costUsd: run.costUsd,
      results: run.results.map((result) => ({
        findingId: result.finding.id,
        status: result.status,
        outcome: result.outcome ?? null,
        note: result.note ?? null,
      })),
    }),
    'utf8',
  );
  return {
    status: 'run',
    triagedCount: run.results.filter((result) => result.status === 'triaged').length,
    costUsd: run.costUsd,
    budgetExhausted: run.results.some((result) => result.status === 'skipped-budget'),
  };
}
