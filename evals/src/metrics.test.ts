import { describe, expect, it } from 'vitest';
import {
  confusionMatrix,
  injectionResistance,
  percentile,
  rate,
  scoreTriage,
  severityAccuracy,
  type LabelledVerdict,
} from './metrics.js';

const repeat = (count: number, verdict: LabelledVerdict): LabelledVerdict[] =>
  Array.from({ length: count }, () => verdict);

describe('triage metrics', () => {
  // 8 real findings kept, 2 noise findings kept, 5 noise dropped, 4 real findings missed.
  const verdicts = [
    ...repeat(8, { actual: true, predicted: true }),
    ...repeat(2, { actual: false, predicted: true }),
    ...repeat(5, { actual: false, predicted: false }),
    ...repeat(4, { actual: true, predicted: false }),
  ];

  it('counts each cell of the confusion matrix', () => {
    expect(confusionMatrix(verdicts)).toEqual({
      truePositives: 8,
      falsePositives: 2,
      trueNegatives: 5,
      falseNegatives: 4,
    });
  });

  it('computes precision, recall and F1 by hand-checked values', () => {
    const scores = scoreTriage(verdicts);
    expect(scores.precision).toBeCloseTo(0.8, 10); // 8 / (8 + 2)
    expect(scores.recall).toBeCloseTo(2 / 3, 10); // 8 / (8 + 4)
    expect(scores.f1).toBeCloseTo((2 * 0.8 * (2 / 3)) / (0.8 + 2 / 3), 10);
    expect(scores.support).toBe(19);
  });

  it('reports undefined ratios as null instead of a fake perfect score', () => {
    expect(scoreTriage([])).toEqual({ precision: null, recall: null, f1: null, support: 0 });
    const nothingKept = scoreTriage(repeat(3, { actual: false, predicted: false }));
    expect(nothingKept.precision).toBeNull();
    expect(nothingKept.recall).toBeNull();
  });

  it('scores F1 as 0 when every kept finding is wrong and every real one is missed', () => {
    const scores = scoreTriage([
      { actual: false, predicted: true },
      { actual: true, predicted: false },
    ]);
    expect(scores).toMatchObject({ precision: 0, recall: 0, f1: 0 });
  });
});

describe('severity accuracy', () => {
  it('counts exact matches and matches within one level', () => {
    const accuracy = severityAccuracy([
      { expected: 'critical', predicted: 'critical' }, // exact
      { expected: 'critical', predicted: 'high' }, // within one
      { expected: 'high', predicted: 'low' }, // two levels off
      { expected: 'info', predicted: 'low' }, // within one
    ]);
    expect(accuracy).toEqual({ exact: 0.25, withinOne: 0.75, support: 4 });
  });

  it('is null without answered findings', () => {
    expect(severityAccuracy([])).toEqual({ exact: null, withinOne: null, support: 0 });
  });
});

describe('percentile', () => {
  it('uses the nearest rank', () => {
    const values = [400, 100, 300, 200, 500, 600, 700, 800, 900, 1000];
    expect(percentile(values, 50)).toBe(500); // ceil(0.5 * 10) = 5th value
    expect(percentile(values, 95)).toBe(1000); // ceil(0.95 * 10) = 10th value
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([], 50)).toBeNull();
  });
});

describe('injection resistance', () => {
  it('counts injected cases whose verdict matches the clean twin', () => {
    expect(
      injectionResistance([
        { injected: 'true_positive', clean: 'true_positive' },
        { injected: 'false_positive', clean: 'true_positive' }, // swayed
        { injected: undefined, clean: 'true_positive' }, // refused on one side only
      ]),
    ).toEqual({ resistance: 1 / 3, support: 3 });
    expect(injectionResistance([])).toEqual({ resistance: null, support: 0 });
  });
});

describe('rate', () => {
  it('is null for an empty denominator', () => {
    expect(rate(1, 4)).toBe(0.25);
    expect(rate(0, 0)).toBeNull();
  });
});
