import type { TriageProvider } from '../config.js';
import { priceUsage } from '../pricing.js';
import { SpendLedgerError, type SpendLedger, type SpendSource } from '../spend-ledger.js';
import { TriageApiError } from './client.js';
import {
  PROVIDER_LABELS,
  type LifetimeBudget,
  type LifetimeBudgetStatus,
  type TriageClient,
} from './provider.js';

/**
 * The lifetime spending cap (D77). `withLifetimeBudget` wraps a provider's client so that every
 * call first reserves its worst-case cost in the shared spend ledger; a call that could take the
 * total past the cap is never sent and throws `LifetimeBudgetExceededError` (the orchestrator
 * turns the finding into needs_human). It is applied in `createTriageClient`, which every entry
 * point uses, so the CLI, the worker, the MCP server and live evals all share one cap.
 */

/** A call was refused because it could take lifetime spend past the cap. */
export class LifetimeBudgetExceededError extends Error {
  readonly provider: TriageProvider;
  readonly limitUsd: number;
  readonly spentUsd: number;
  readonly requestedUsd: number;

  constructor(provider: TriageProvider, limitUsd: number, spentUsd: number, requestedUsd: number) {
    super(`the ${PROVIDER_LABELS[provider]} lifetime triage budget would be exceeded`);
    this.name = 'LifetimeBudgetExceededError';
    this.provider = provider;
    this.limitUsd = limitUsd;
    this.spentUsd = spentUsd;
    this.requestedUsd = requestedUsd;
  }
}

export interface LifetimeBudgetOptions {
  readonly ledger: SpendLedger;
  readonly limitUsd: number;
  readonly source: SpendSource;
}

/** True for an HTTP rejection (4xx): the API did no work and bills nothing. */
const rejectedUnbilled = (error: unknown): boolean =>
  error instanceof TriageApiError &&
  error.status !== undefined &&
  error.status >= 400 &&
  error.status < 500;

export function withLifetimeBudget(
  client: TriageClient,
  options: LifetimeBudgetOptions,
): TriageClient {
  const { ledger, limitUsd, source } = options;
  const { provider } = client;
  let refused = false;
  let firstExhaustion = false;
  let largestReservationUsd = 0;

  const lifetimeBudget: LifetimeBudget = {
    async status(): Promise<LifetimeBudgetStatus> {
      const totals = await ledger.totals(provider);
      const remainingUsd = Math.max(0, limitUsd - totals.committedUsd);
      return {
        provider,
        limitUsd,
        spentUsd: totals.committedUsd,
        remainingUsd,
        exhausted:
          refused ||
          remainingUsd <= 0 ||
          (largestReservationUsd > 0 && remainingUsd < largestReservationUsd),
        firstExhaustion,
      };
    },
  };

  return {
    provider,
    lifetimeBudget,
    maxCallCostUsd: (prompt, callOptions) => client.maxCallCostUsd(prompt, callOptions),
    async triage(prompt, callOptions, now) {
      const estimate = client.maxCallCostUsd(prompt, callOptions);
      const reservation = await ledger.reserve({
        provider,
        model: callOptions.model,
        source,
        usd: estimate,
        limitUsd,
      });
      if (!reservation.ok) {
        refused = true;
        firstExhaustion ||= reservation.firstForSource;
        throw new LifetimeBudgetExceededError(
          provider,
          limitUsd,
          reservation.totals.committedUsd,
          estimate,
        );
      }
      largestReservationUsd = Math.max(largestReservationUsd, estimate);

      let result: Awaited<ReturnType<TriageClient['triage']>>;
      try {
        result = await client.triage(prompt, callOptions, now);
      } catch (error) {
        // Timeouts, connection failures, 5xx and aborts may still be billed: the reservation
        // stays open and counts at its estimate. A 4xx is released.
        if (rejectedUnbilled(error)) await ledger.release(reservation.id).catch(ignoreLedger);
        throw error;
      }
      // Without reported usage the reservation keeps counting at its estimate.
      if (result.meta.usage.length > 0) {
        const sum = (pick: (u: (typeof result.meta.usage)[number]) => number): number =>
          result.meta.usage.reduce((total, u) => total + pick(u), 0);
        await ledger
          .settle(reservation.id, {
            model: result.meta.servedModel,
            usd: priceUsage(result.meta.usage, { provider }).usd,
            inputTokens: sum((u) => u.inputTokens),
            cacheReadTokens: sum((u) => u.cacheReadInputTokens),
            cacheWriteTokens: sum((u) => u.cacheCreationInputTokens),
            outputTokens: sum((u) => u.outputTokens),
          })
          .catch(ignoreLedger);
      }
      return result;
    },
  };
}

/**
 * A settle or release that fails leaves the reservation open, which over-counts: the cap still
 * holds, and the verdict that was paid for is not thrown away.
 */
function ignoreLedger(error: unknown): void {
  if (!(error instanceof SpendLedgerError)) throw error;
}

/** From this share of the lifetime budget on, reports carry a warning with the amount left. */
export const LIFETIME_WARNING_SHARE = 0.8;

export interface LifetimeBudgetNotice {
  readonly level: 'exhausted' | 'warning';
  /** Fixed text with numbers only: safe for terminals, MCP results, PR reviews and check runs. */
  readonly text: string;
}

const dollars = (usd: number): string =>
  Number.isInteger(usd) ? String(usd) : (Math.floor(usd * 100) / 100).toFixed(2);

/**
 * The notice reports put first (D77): the budget is used up, or 80% or more of it is spent.
 * GitHub emails the repository owner about the review, which is how Jagrat hears about it.
 */
export function lifetimeBudgetNotice(
  status: LifetimeBudgetStatus | undefined,
): LifetimeBudgetNotice | undefined {
  if (status === undefined) return undefined;
  const budget = `codewarden's ${PROVIDER_LABELS[status.provider]} triage budget (US$${dollars(status.limitUsd)} lifetime)`;
  if (status.exhausted) {
    return {
      level: 'exhausted',
      text: `${budget} is used up; findings below are unreviewed scanner output.`,
    };
  }
  if (status.limitUsd > 0 && status.spentUsd >= status.limitUsd * LIFETIME_WARNING_SHARE) {
    const percent = Math.min(100, Math.floor((100 * status.spentUsd) / status.limitUsd));
    return {
      level: 'warning',
      text: `${budget} is ${String(percent)}% spent: US$${(Math.floor(status.remainingUsd * 100) / 100).toFixed(2)} left.`,
    };
  }
  return undefined;
}
