import { describe, expect, it } from 'vitest';
import {
  BudgetGuard,
  loadCoreConfig,
  MODEL_PRICING,
  priceUsage,
  PRICING_CHECKED_ON,
  type ModelUsage,
} from './index.js';

const usage = (model: string, overrides: Partial<ModelUsage> = {}): ModelUsage => ({
  model,
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  ...overrides,
});

describe('MODEL_PRICING', () => {
  it('covers every model codewarden can be configured with by default, plus fallback targets', () => {
    const { triage } = loadCoreConfig({});
    for (const model of [
      triage.model,
      triage.fastModel,
      triage.judgeModel,
      'claude-opus-5',
      'claude-sonnet-5',
    ]) {
      expect(MODEL_PRICING).toHaveProperty([model]);
    }
  });

  it('records when the prices were checked', () => {
    expect(PRICING_CHECKED_ON).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
  });

  it('keeps the 5-minute cache write at 1.25x and the 1-hour write at 2x the input price', () => {
    for (const pricing of Object.values(MODEL_PRICING)) {
      for (const rates of [
        pricing.standard,
        ...(pricing.longPrompt ? [pricing.longPrompt.rates] : []),
      ]) {
        expect(rates.cacheWrite5m).toBeCloseTo(rates.input * 1.25, 10);
        expect(rates.cacheWrite1h).toBeCloseTo(rates.input * 2, 10);
      }
    }
  });
});

describe('priceUsage', () => {
  it('prices input, output and cache reads at the model’s own rates', () => {
    // Opus 5.5: 120 x $4 + 300 x $20 + 1,800 x $0.20 per million tokens.
    const cost = priceUsage([
      usage('claude-opus-5-5', { inputTokens: 120, outputTokens: 300, cacheReadInputTokens: 1800 }),
    ]);
    expect(cost.usd).toBeCloseTo(0.00048 + 0.006 + 0.00036, 12);
    expect(cost.estimated).toBe(false);
  });

  it('prices cache writes at the 5-minute rate', () => {
    expect(
      priceUsage([usage('claude-opus-5-5', { cacheCreationInputTokens: 2000 })]).usd,
    ).toBeCloseTo(0.01, 12);
  });

  it('prices each model of a fallback call separately', () => {
    const cost = priceUsage([
      usage('claude-opus-5-5', { inputTokens: 1000, outputTokens: 100 }),
      usage('claude-opus-5', { inputTokens: 1000, outputTokens: 100 }),
    ]);
    expect(cost.lines.map((line) => line.usd)).toEqual([
      expect.closeTo(0.004 + 0.002, 12) as unknown,
      expect.closeTo(0.005 + 0.0025, 12) as unknown,
    ]);
    expect(cost.usd).toBeCloseTo(0.0135, 12);
  });

  it('applies the Haiku 5.5 long-prompt tier to every category when the prompt is over 100,000 tokens', () => {
    const over = priceUsage([
      usage('claude-haiku-5-5', {
        inputTokens: 90_000,
        cacheReadInputTokens: 10_001,
        outputTokens: 1000,
      }),
    ]);
    // 90,000 x $0.50 + 10,001 x $0.05 + 1,000 x $2.50 per million tokens.
    expect(over.usd).toBeCloseTo(0.045 + 0.00050005 + 0.0025, 12);
    expect(over.lines[0]?.tier).toBe('long-prompt');
    const at = priceUsage([
      usage('claude-haiku-5-5', { inputTokens: 90_000, cacheReadInputTokens: 10_000 }),
    ]);
    expect(at.lines[0]?.tier).toBe('standard');
    expect(at.usd).toBeCloseTo(0.009 + 0.0001, 12);
  });

  it('halves input and output for batch requests, not cache reads', () => {
    const cost = priceUsage(
      [
        usage('claude-opus-5-5', {
          inputTokens: 120,
          outputTokens: 300,
          cacheReadInputTokens: 1800,
        }),
      ],
      {
        batch: true,
      },
    );
    expect(cost.usd).toBeCloseTo((0.00048 + 0.006) / 2 + 0.00036, 12);
  });

  it('prices an unknown model at worst-case rates and says so', () => {
    const cost = priceUsage([
      usage('claude-future-9', { inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    ]);
    expect(cost.estimated).toBe(true);
    expect(cost.usd).toBe(10 + 50);
  });

  it('is not fooled by inherited object keys', () => {
    expect(priceUsage([usage('constructor', { inputTokens: 1_000_000 })]).estimated).toBe(true);
  });
});

describe('BudgetGuard', () => {
  it('always allows the first call, then stops when the next call might not fit', () => {
    const guard = new BudgetGuard(1);
    expect(guard.canSpend()).toBe(true);
    guard.record(0.3);
    expect(guard.canSpend()).toBe(true);
    guard.record(0.5);
    expect(guard).toMatchObject({ spentUsd: 0.8, calls: 2 });
    expect(guard.remainingUsd).toBeCloseTo(0.2, 12);
    expect(guard.canSpend()).toBe(false);
  });

  it('rejects a budget that is not a positive amount', () => {
    expect(() => new BudgetGuard(0)).toThrow(RangeError);
    expect(() => new BudgetGuard(Number.NaN)).toThrow(RangeError);
  });
});
