import type { Logger } from 'pino';
import type { Finding } from '../finding.js';
import { BudgetGuard, priceUsage, type CallCost } from '../pricing.js';
import type { KnownSecret } from '../redaction.js';
import {
  callTriage,
  TriageApiError,
  type CallMeta,
  type CreateMessage,
  type TriageCallResult,
} from './client.js';
import {
  buildTriagePrompt,
  PROMPT_VERSION,
  readCodeWindow,
  renderFinding,
  renderReviewContext,
  type ReviewContext,
} from './prompt.js';
import { applyTriagePolicy, type TriageOutcome } from './verdict.js';
import type { Effort } from '../config.js';

/**
 * Triage a review's findings (PLAN task 2.6): most severe first, up to a cap, a few at a time,
 * within a dollar budget. One finding's failure never affects another's. Every call is logged
 * with IDs, models, tokens, cost and latency only: never prompt, code or model text (task 2.5).
 */

export const DEFAULT_TRIAGE_CONCURRENCY = 4;

export interface TriageRunOptions {
  readonly create: CreateMessage;
  readonly model: string;
  readonly effort: Effort;
  /** The scanned checkout, for code windows. */
  readonly root: string;
  readonly reviewContext: ReviewContext;
  /** Secret values the scan found (gitleaks), removed from every code window. */
  readonly knownSecrets?: readonly KnownSecret[];
  readonly maxFindings: number;
  readonly budgetUsd: number;
  readonly concurrency?: number;
  readonly logger?: Logger;
  readonly now?: () => number;
}

export const TRIAGE_STATUSES = [
  'triaged',
  'needs-human',
  'skipped-limit',
  'skipped-budget',
  'skipped-unavailable',
] as const;
export type TriageStatus = (typeof TRIAGE_STATUSES)[number];

export interface TriagedFinding {
  readonly finding: Finding;
  readonly status: TriageStatus;
  /** Present when the model answered (`triaged`) or a stand-in verdict was made (`needs-human`). */
  readonly outcome: TriageOutcome | undefined;
  /** Why the finding was not triaged normally (value-free). */
  readonly note: string | undefined;
  readonly cost: CallCost | undefined;
  readonly meta: CallMeta | undefined;
}

export interface TriageRun {
  /** In the order of the input findings. */
  readonly results: readonly TriagedFinding[];
  readonly calls: number;
  readonly costUsd: number;
  readonly costEstimated: boolean;
  readonly promptVersion: string;
}

/** The share of prompt tokens served from the cache. */
export function cacheHitRatio(meta: CallMeta): number {
  const totals = meta.usage.reduce(
    (sum, u) => ({
      read: sum.read + u.cacheReadInputTokens,
      all: sum.all + u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens,
    }),
    { read: 0, all: 0 },
  );
  return totals.all === 0 ? 0 : totals.read / totals.all;
}

/** The fields logged for one call: identifiers and numbers only. */
export function triageLogFields(
  finding: Finding,
  result: TriageCallResult,
  cost: CallCost,
): Record<string, unknown> {
  const { meta } = result;
  const sum = (pick: (u: CallMeta['usage'][number]) => number) =>
    meta.usage.reduce((total, u) => total + pick(u), 0);
  return {
    event: 'triage.call',
    findingId: finding.id,
    requestId: meta.requestId,
    outcome: result.kind,
    ...(result.kind === 'refusal' ? { refusalCategory: result.category } : {}),
    requestedModel: meta.requestedModel,
    servedModel: meta.servedModel,
    fellBack: meta.fellBack,
    inputTokens: sum((u) => u.inputTokens),
    outputTokens: sum((u) => u.outputTokens),
    cacheReadTokens: sum((u) => u.cacheReadInputTokens),
    cacheWriteTokens: sum((u) => u.cacheCreationInputTokens),
    cacheHitRatio: cacheHitRatio(meta),
    costUsd: cost.usd,
    costEstimated: cost.estimated,
    latencyMs: meta.latencyMs,
    promptVersion: PROMPT_VERSION,
  };
}

/** A visible stand-in verdict for a finding the model could not judge. */
function needsHuman(finding: Finding, reason: string): TriageOutcome {
  return {
    verdict: {
      verdict: 'needs_human',
      severity: finding.scannerSeverity,
      exploitability: 'unknown',
      confidence: 'low',
      reasoning: reason,
      attackScenario: undefined,
      fix: undefined,
    },
    visibility: 'shown',
    dismissalOverridden: false,
    policyNotes: [],
  };
}

const skipped = (finding: Finding, status: TriageStatus, note: string): TriagedFinding => ({
  finding,
  status,
  outcome: undefined,
  note,
  cost: undefined,
  meta: undefined,
});

export async function triageFindings(
  findings: readonly Finding[],
  options: TriageRunOptions,
): Promise<TriageRun> {
  const budget = new BudgetGuard(options.budgetUsd);
  const reviewContext = renderReviewContext(options.reviewContext);
  const results: (TriagedFinding | undefined)[] = findings.map(() => undefined);
  let costEstimated = false;
  let unavailable: string | undefined;

  // Most severe first (findings arrive sorted from scanDirectory); the rest are over the cap.
  const queue = findings
    .slice(0, options.maxFindings)
    .map((finding, index) => ({ finding, index }));
  findings.slice(options.maxFindings).forEach((finding, offset) => {
    results[options.maxFindings + offset] = skipped(
      finding,
      'skipped-limit',
      'over the per-review finding limit',
    );
  });

  async function triageOne(finding: Finding): Promise<TriagedFinding> {
    if (unavailable !== undefined) return skipped(finding, 'skipped-unavailable', unavailable);
    if (!budget.canSpend()) return skipped(finding, 'skipped-budget', 'the review budget is spent');
    const window = await readCodeWindow(options.root, finding, options.knownSecrets);
    const prompt = buildTriagePrompt(reviewContext, renderFinding(finding, window));
    let result: TriageCallResult;
    try {
      result = await callTriage(
        options.create,
        prompt,
        { model: options.model, effort: options.effort },
        options.now,
      );
    } catch (error) {
      if (!(error instanceof TriageApiError)) throw error;
      if (error.status === 401 || error.status === 403)
        unavailable = `triage unavailable: ${error.message}`;
      options.logger?.warn(
        {
          event: 'triage.error',
          findingId: finding.id,
          retryable: error.retryable,
          status: error.status,
        },
        'triage call failed',
      );
      return {
        ...skipped(finding, 'needs-human', `triage failed: ${error.message}`),
        outcome: needsHuman(
          finding,
          'Automated triage failed for this finding; review it manually.',
        ),
      };
    }
    const cost = priceUsage(result.meta.usage);
    budget.record(cost.usd);
    costEstimated ||= cost.estimated;
    options.logger?.info(triageLogFields(finding, result, cost), 'triage call');
    switch (result.kind) {
      case 'verdict':
        return {
          finding,
          status: 'triaged',
          outcome: applyTriagePolicy(finding, result.verdict),
          note: undefined,
          cost,
          meta: result.meta,
        };
      case 'refusal':
        return {
          finding,
          status: 'needs-human',
          outcome: needsHuman(
            finding,
            'The model declined to assess this finding; review it manually.',
          ),
          note: `refused${result.category === null ? '' : ` (${result.category})`}`,
          cost,
          meta: result.meta,
        };
      case 'invalid':
        return {
          finding,
          status: 'needs-human',
          outcome: needsHuman(
            finding,
            'The model gave no usable verdict for this finding; review it manually.',
          ),
          note: result.reason,
          cost,
          meta: result.meta,
        };
    }
  }

  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, options.concurrency ?? DEFAULT_TRIAGE_CONCURRENCY) },
    async () => {
      while (next < queue.length) {
        const item = queue[next];
        next += 1;
        if (item !== undefined) results[item.index] = await triageOne(item.finding);
      }
    },
  );
  await Promise.all(workers);

  const done = results.filter((r): r is TriagedFinding => r !== undefined);
  return {
    results: done,
    calls: budget.calls,
    costUsd: budget.spentUsd,
    costEstimated,
    promptVersion: PROMPT_VERSION,
  };
}
