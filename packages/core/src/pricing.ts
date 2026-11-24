import type { ModelUsage } from './triage/client.js';

/**
 * Claude API prices and the per-review budget guard (ARCHITECTURE §5, DECISIONS D39).
 *
 * Rates are USD per million tokens, copied from the official pricing page on the date below.
 * Re-check them before publishing cost numbers: prices change, and an eval's cost-per-PR claim
 * is only as good as this table.
 */
export const PRICING_SOURCE = 'https://platform.claude.com/docs/en/about-claude/pricing';
export const PRICING_CHECKED_ON = '2026-11-24';

export interface Rates {
  readonly input: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly output: number;
}

export interface ModelPricing {
  readonly standard: Rates;
  /** A request whose prompt (input + cache reads + cache writes) is over the threshold pays these. */
  readonly longPrompt?: { readonly overTokens: number; readonly rates: Rates };
}

export const MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
  'claude-fable-5-2': {
    standard: { input: 8, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.2, output: 40 },
  },
  'claude-fable-5-1': {
    standard: { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 0.25, output: 50 },
  },
  'claude-opus-5-5': {
    standard: { input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
  },
  'claude-opus-5': {
    standard: { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  },
  'claude-opus-4-8': {
    standard: { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  },
  'claude-sonnet-5-5': {
    standard: { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 },
  },
  'claude-sonnet-5': {
    standard: { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2, output: 10 },
  },
  'claude-haiku-5-5': {
    standard: { input: 0.1, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01, output: 0.5 },
    longPrompt: {
      overTokens: 100_000,
      rates: { input: 0.5, cacheWrite5m: 0.625, cacheWrite1h: 1, cacheRead: 0.05, output: 2.5 },
    },
  },
};

/** The Batch API halves input and output prices (the page lists no batch cache prices). */
export const BATCH_DISCOUNT = 0.5;

/** For a model missing from the table: the highest rate of each kind, so budgets err high. */
const WORST_CASE: Rates = (() => {
  const all = Object.values(MODEL_PRICING).flatMap((pricing) => [
    pricing.standard,
    ...(pricing.longPrompt === undefined ? [] : [pricing.longPrompt.rates]),
  ]);
  const max = (key: keyof Rates) => Math.max(...all.map((rates) => rates[key]));
  return {
    input: max('input'),
    cacheWrite5m: max('cacheWrite5m'),
    cacheWrite1h: max('cacheWrite1h'),
    cacheRead: max('cacheRead'),
    output: max('output'),
  };
})();

export interface CostLine {
  readonly model: string;
  readonly usd: number;
  readonly tier: 'standard' | 'long-prompt';
  /** True when the model is not in the table and was priced at worst-case rates. */
  readonly estimated: boolean;
}

export interface CallCost {
  readonly usd: number;
  readonly lines: readonly CostLine[];
  readonly estimated: boolean;
}

const PER_TOKEN = 1 / 1_000_000;

/**
 * Price one call's usage, each model at its own rates (a fallback is billed at the fallback
 * model's rates). Cache writes are priced at the 5-minute rate: codewarden only uses the default
 * 5-minute cache TTL.
 */
export function priceUsage(
  usage: readonly ModelUsage[],
  options: { readonly batch?: boolean } = {},
): CallCost {
  const lines = usage.map((entry): CostLine => {
    const pricing = Object.hasOwn(MODEL_PRICING, entry.model)
      ? MODEL_PRICING[entry.model]
      : undefined;
    const promptTokens =
      entry.inputTokens + entry.cacheReadInputTokens + entry.cacheCreationInputTokens;
    const longRates =
      pricing?.longPrompt !== undefined && promptTokens > pricing.longPrompt.overTokens
        ? pricing.longPrompt.rates
        : undefined;
    const long = longRates !== undefined;
    const rates = longRates ?? pricing?.standard ?? WORST_CASE;
    const discount = options.batch === true ? BATCH_DISCOUNT : 1;
    const usd =
      (entry.inputTokens * rates.input * discount +
        entry.outputTokens * rates.output * discount +
        entry.cacheCreationInputTokens * rates.cacheWrite5m +
        entry.cacheReadInputTokens * rates.cacheRead) *
      PER_TOKEN;
    return {
      model: entry.model,
      usd,
      tier: long ? 'long-prompt' : 'standard',
      estimated: pricing === undefined,
    };
  });
  return {
    usd: lines.reduce((sum, line) => sum + line.usd, 0),
    lines,
    estimated: lines.some((line) => line.estimated),
  };
}

/**
 * The per-review spending cap (`CODEWARDEN_MAX_COST_USD_PER_PR`). Another call is allowed while
 * the amount spent plus the most expensive call so far fits under the limit, so the cap can be
 * exceeded by at most one call's cost; the first call is always allowed.
 */
export class BudgetGuard {
  readonly limitUsd: number;
  #spentUsd = 0;
  #largestCallUsd = 0;
  #calls = 0;

  constructor(limitUsd: number) {
    if (!(limitUsd > 0)) throw new RangeError('the budget must be a positive amount');
    this.limitUsd = limitUsd;
  }

  record(usd: number): void {
    this.#spentUsd += usd;
    this.#largestCallUsd = Math.max(this.#largestCallUsd, usd);
    this.#calls += 1;
  }

  get spentUsd(): number {
    return this.#spentUsd;
  }

  get calls(): number {
    return this.#calls;
  }

  get remainingUsd(): number {
    return Math.max(0, this.limitUsd - this.#spentUsd);
  }

  canSpend(): boolean {
    return this.#spentUsd + this.#largestCallUsd <= this.limitUsd;
  }
}
