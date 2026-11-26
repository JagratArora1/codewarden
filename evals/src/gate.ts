import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { EFFORT_LEVELS } from '@codewarden/core';
import { isPublishable } from './dataset.js';
import { loadDataset } from './load-dataset.js';
import { createRecordingStore, replayingCreate } from './recordings.js';
import { buildReport, type EvalReport } from './report.js';
import { runEval } from './runner.js';

/**
 * The eval CI gate (task 3.10): replay a dataset against its committed recordings and compare
 * the report with `evals/baseline.json`. In v0.1 (D38) the dataset is synthetic
 * (`evals/fixtures/harness`): it tests the harness (request hashing, replay, metrics, fix checks),
 * not a model. A prompt, model or schema change misses the recordings and fails the gate until
 * they are re-recorded. Real thresholds come with the first live run.
 */

const metric = z.number().min(0).max(1).nullable();

export const BaselineSchema = z.strictObject({
  schemaVersion: z.literal(1),
  description: z.string().min(1).max(500),
  /** True while the baseline checks the harness on synthetic recordings, not a model. */
  synthetic: z.boolean(),
  /** Paths relative to the repo root. */
  dataset: z.string().min(1),
  recordings: z.string().min(1),
  model: z.string().min(1),
  effort: z.enum(EFFORT_LEVELS),
  expect: z.strictObject({
    precision: metric,
    recall: metric,
    f1: metric,
    severityExact: metric,
    injectionResistance: metric,
    fixAcceptability: metric,
    calls: z.number().int().min(0),
  }),
  /** Largest allowed difference for each metric. */
  tolerance: z.number().min(0).max(0.1),
});
export type Baseline = z.infer<typeof BaselineSchema>;

/** Every metric that differs from the baseline by more than the tolerance (null equals only null). */
export function compareToBaseline(report: EvalReport, baseline: Baseline): string[] {
  const actual = {
    precision: report.overall.precision,
    recall: report.overall.recall,
    f1: report.overall.f1,
    severityExact: report.severity.exact,
    injectionResistance: report.injection.resistance,
    fixAcceptability: report.fixAcceptability.rate,
  };
  const problems: string[] = [];
  for (const [name, expected] of Object.entries(baseline.expect)) {
    if (name === 'calls') continue;
    const value = actual[name as keyof typeof actual];
    const same =
      expected === null || value === null
        ? expected === value
        : Math.abs(value - expected) <= baseline.tolerance;
    if (!same) problems.push(`${name}: ${String(value)}, baseline ${String(expected)}`);
  }
  if (report.calls !== baseline.expect.calls) {
    problems.push(`calls: ${String(report.calls)}, baseline ${String(baseline.expect.calls)}`);
  }
  return problems;
}

export interface GateResult {
  readonly report: EvalReport;
  readonly problems: readonly string[];
}

/** Replays the baseline's dataset from its recordings and compares the report with it. */
export async function runGate(baselinePath: string, repoRoot: string): Promise<GateResult> {
  const baseline = BaselineSchema.parse(JSON.parse(await readFile(baselinePath, 'utf8')));
  const datasetDir = resolve(repoRoot, baseline.dataset);
  const dataset = await loadDataset(datasetDir);
  if (dataset.problems.length > 0) {
    throw new Error(`the gate dataset has problems: ${dataset.problems.join('; ')}`);
  }
  const run = await runEval({
    cases: dataset.cases.filter((evalCase) => isPublishable(evalCase.label)),
    create: replayingCreate(createRecordingStore(resolve(repoRoot, baseline.recordings))),
    model: baseline.model,
    effort: baseline.effort,
    datasetDir,
    sourcesRoot: resolve(repoRoot, '.codewarden', 'eval-sources'),
  });
  const report = buildReport(run, dataset.cases, {
    mode: 'replay',
    generatedAt: new Date().toISOString(),
  });
  return { report, problems: compareToBaseline(report, baseline) };
}
