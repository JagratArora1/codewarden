import type { Logger } from 'pino';
import type { TriageProvider } from '../config.js';
import type { Finding } from '../finding.js';
import { BudgetGuard, priceUsage, type CallCost } from '../pricing.js';
import type { KnownSecret } from '../redaction.js';
import { SpendLedgerError } from '../spend-ledger.js';
import {
  TriageApiError,
  type CallMeta,
  type CreateMessage,
  type TriageCallResult,
} from './client.js';
import { LifetimeBudgetExceededError } from './lifetime-budget.js';
import { anthropicTriageClient, type LifetimeBudgetStatus, type TriageClient } from './provider.js';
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

interface TriageRunSettings {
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
  /** Aborts requests in flight (the MCP server's cancellation); the rest fail fast. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * The model is reached through a `TriageClient` (the provider seam, D77). Callers that only have
 * an Anthropic transport may pass `create`, which is the same as
 * `client: anthropicTriageClient(create)`.
 */
export type TriageRunOptions = TriageRunSettings &
  (
    | { readonly client: TriageClient; readonly create?: undefined }
    | { readonly create: CreateMessage; readonly client?: undefined }
  );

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
  /** Who answered (absent in runs built before the provider seam). */
  readonly provider?: TriageProvider;
  /** Where the lifetime cap stands after the run, when one applies (D77). */
  readonly lifetimeBudget?: LifetimeBudgetStatus | undefined;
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
  provider: TriageProvider = 'anthropic',
): Record<string, unknown> {
  const { meta } = result;
  const sum = (pick: (u: CallMeta['usage'][number]) => number) =>
    meta.usage.reduce((total, u) => total + pick(u), 0);
  return {
    event: 'triage.call',
    findingId: finding.id,
    requestId: meta.requestId,
    provider,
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

function clientOf(options: TriageRunOptions): TriageClient {
  if (options.client !== undefined) return options.client;
  return anthropicTriageClient(options.create);
}

export async function triageFindings(
  findings: readonly Finding[],
  options: TriageRunOptions,
): Promise<TriageRun> {
  const client = clientOf(options);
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
      result = await client.triage(
        prompt,
        {
          model: options.model,
          effort: options.effort,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        options.now,
      );
    } catch (error) {
      if (error instanceof LifetimeBudgetExceededError || error instanceof SpendLedgerError) {
        // Never sent: the lifetime cap (D77) would be passed, or the ledger can't vouch for it.
        const exhausted = error instanceof LifetimeBudgetExceededError;
        options.logger?.warn(
          {
            event: exhausted ? 'triage.budget_exhausted' : 'triage.ledger_unavailable',
            findingId: finding.id,
            provider: client.provider,
          },
          exhausted
            ? 'triage call refused by the lifetime budget'
            : 'triage call refused: the spend ledger is unavailable',
        );
        const note = exhausted
          ? 'the lifetime triage budget is used up'
          : 'the spend ledger is unavailable';
        return {
          ...skipped(finding, 'needs-human', note),
          outcome: needsHuman(
            finding,
            exhausted
              ? 'The lifetime triage budget is used up, so this finding was not sent to the model; review it manually.'
              : 'The spend ledger could not be checked, so this finding was not sent to the model; review it manually.',
          ),
        };
      }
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
    const cost = priceUsage(result.meta.usage, { provider: client.provider });
    budget.record(cost.usd);
    costEstimated ||= cost.estimated;
    options.logger?.info(triageLogFields(finding, result, cost, client.provider), 'triage call');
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
  let lifetimeBudget: LifetimeBudgetStatus | undefined;
  try {
    lifetimeBudget = await client.lifetimeBudget?.status();
  } catch (error) {
    if (!(error instanceof SpendLedgerError)) throw error;
  }
  return {
    results: done,
    calls: budget.calls,
    costUsd: budget.spentUsd,
    costEstimated,
    promptVersion: PROMPT_VERSION,
    provider: client.provider,
    ...(client.lifetimeBudget === undefined ? {} : { lifetimeBudget }),
  };
}
