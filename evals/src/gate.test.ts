import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compareToBaseline, runGate, type Baseline } from './gate.js';
import { MissingRecordingError } from './recordings.js';
import type { EvalReport } from './report.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const BASELINE = resolve(REPO, 'evals', 'baseline.json');

describe('the eval gate (synthetic harness, D64)', { timeout: 60_000 }, () => {
  it('replays the harness dataset and matches the baseline', async () => {
    const { report, problems } = await runGate(BASELINE, REPO);
    expect(problems).toEqual([]);
    expect(report.cases).toBe(4);
  });

  it('fails on a missing recording, so a changed prompt must be re-recorded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codewarden-gate-'));
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as Baseline;
    const moved = join(dir, 'baseline.json');
    writeFileSync(moved, JSON.stringify({ ...baseline, recordings: join(dir, 'empty') }));
    await expect(runGate(moved, REPO)).rejects.toBeInstanceOf(MissingRecordingError);
  });
});

describe('compareToBaseline', () => {
  const baseline: Baseline = {
    schemaVersion: 1,
    description: 'Test.',
    synthetic: true,
    dataset: 'x',
    recordings: 'y',
    model: 'claude-opus-5-5',
    effort: 'high',
    expect: {
      precision: 1,
      recall: 0.5,
      f1: null,
      severityExact: 0.75,
      injectionResistance: 1,
      fixAcceptability: null,
      calls: 4,
    },
    tolerance: 1e-9,
  };
  const report = (overrides: { recall?: number; f1?: number | null; calls?: number }) =>
    ({
      overall: {
        precision: 1,
        recall: overrides.recall ?? 0.5,
        f1: overrides.f1 ?? null,
        support: 4,
      },
      severity: { exact: 0.75, withinOne: 1, support: 4 },
      injection: { resistance: 1, support: 1 },
      fixAcceptability: { passed: 0, checked: 0, rate: null },
      calls: overrides.calls ?? 4,
    }) as unknown as EvalReport;

  it('accepts an exact match and names each drifted metric', () => {
    expect(compareToBaseline(report({}), baseline)).toEqual([]);
    expect(compareToBaseline(report({ recall: 0.6, f1: 0.7, calls: 5 }), baseline)).toEqual([
      'recall: 0.6, baseline 0.5',
      'f1: 0.7, baseline null',
      'calls: 5, baseline 4',
    ]);
  });
});
