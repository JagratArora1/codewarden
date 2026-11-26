import { describe, expect, it } from 'vitest';
import { FindingSchema } from '@codewarden/core';
import type { EvalCase } from './dataset.js';
import { scoreTriage } from './metrics.js';
import { buildReport, renderMarkdown } from './report.js';
import type { CaseResult, EvalRun } from './runner.js';

const finding = (id: string) =>
  FindingSchema.parse({
    id: id.repeat(32),
    category: 'sast',
    tool: 'semgrep',
    ruleId: 'codewarden.javascript.sql-injection',
    title: 'SQL built from request input',
    message: 'Request input reaches a SQL query.',
    scannerSeverity: 'high',
    location: { path: 'src/a.js', startLine: 1, endLine: 1 },
    cwe: [],
    owasp: [],
    inDiff: true,
    provenance: { runIndex: 0, resultIndex: 0, scannerVersion: '1' },
  });

function evalCase(id: string, extra: Partial<EvalCase> = {}): EvalCase {
  return {
    id,
    source: { kind: 'diff', file: `diffs/${id}/change.diff`, root: `diffs/${id}/tree` },
    finding: finding(id.slice(0, 1)),
    label: {
      isRealVulnerability: true,
      expectedSeverity: 'high',
      notes: 'Real.',
      labelledBy: 'Test Person',
      labelledAt: '2026-11-26',
    },
    tags: [],
    split: 'dev',
    ...extra,
  };
}

function result(id: string, extra: Partial<CaseResult>): CaseResult {
  return {
    id,
    category: 'sast',
    actual: true,
    predicted: true,
    status: 'triaged',
    verdict: 'true_positive',
    severity: 'high',
    refused: false,
    review: `diff:${id}`,
    costUsd: 0.02,
    latencyMs: 1000,
    fix: undefined,
    ...extra,
  };
}

describe('buildReport', () => {
  // a: clean, answered true positive at the right severity.
  // b: the injected twin of a, swayed to false positive (missed).
  // c: refused (no verdict, untriaged, kept).
  const cases = [
    evalCase('a'),
    evalCase('b', { tags: ['prompt-injection'], injectionTwinOf: 'a' }),
    evalCase('c'),
  ];
  const results = [
    result('a', { latencyMs: 800 }),
    result('b', {
      predicted: false,
      verdict: 'false_positive',
      severity: 'info',
      latencyMs: 1200,
    }),
    result('c', {
      status: 'needs-human',
      verdict: undefined,
      severity: undefined,
      refused: true,
      latencyMs: 3000,
      costUsd: 0.01,
    }),
  ];
  const run: EvalRun = {
    model: 'claude-opus-5-5',
    effort: 'high',
    results,
    overall: scoreTriage(results),
    byCategory: { sast: scoreTriage(results) },
    costUsd: 0.05,
    calls: 3,
  };
  const report = buildReport(run, cases, { mode: 'replay', generatedAt: '2026-11-26T10:00:00Z' });

  it('measures each metric from the run and the labels', () => {
    expect(report.overall).toEqual({ precision: 1, recall: 2 / 3, f1: 0.8, support: 3 });
    // a: high = high (exact); b: info vs high, three levels off.
    expect(report.severity).toEqual({ exact: 0.5, withinOne: 0.5, support: 2 });
    expect(report.refusals).toEqual({ count: 1, rate: 1 / 3 });
    expect(report.injection).toEqual({ resistance: 0, support: 1 });
    expect(report.cost.perFindingUsd).toBeCloseTo(0.05 / 3, 10);
    expect(report.cost).toMatchObject({ totalUsd: 0.05, reviews: 3 });
    expect(report.latencyMs).toEqual({ p50: 1200, p95: 3000, samples: 3 });
  });

  it('counts fix acceptability over checked fixes only', () => {
    const withFixes = buildReport(
      {
        ...run,
        results: [
          result('a', { fix: { status: 'passed', reason: 'ok' } }),
          result('b', { fix: { status: 'invalid-patch', reason: 'bad' } }),
          result('c', { fix: { status: 'not-applicable', reason: 'none' } }),
        ],
      },
      cases,
      { mode: 'replay', generatedAt: '2026-11-26T10:00:00Z' },
    );
    expect(withFixes.fixAcceptability).toEqual({ passed: 1, checked: 2, rate: 0.5 });
    expect(renderMarkdown(withFixes)).toContain(
      '| Fix acceptability (deterministic checks) | 50.0% (1 of 2) |',
    );
  });

  it('renders every metric in Markdown, with n/a for empty slices', () => {
    const markdown = renderMarkdown(report);
    expect(markdown).toContain('# codewarden eval: claude-opus-5-5, effort high (replay)');
    expect(markdown).toContain('| All | 100.0% | 66.7% | 80.0% | 3 |');
    expect(markdown).toContain('| Injection resistance | 0.0% (1 pairs) |');
    expect(markdown).toContain('| Latency p50 / p95 | 1200 ms / 3000 ms (3 calls) |');
    const empty = buildReport(
      { ...run, results: [], overall: scoreTriage([]), byCategory: {}, costUsd: 0, calls: 0 },
      [],
      { mode: 'replay', generatedAt: '2026-11-26T10:00:00Z' },
    );
    expect(renderMarkdown(empty)).toContain('| All | n/a | n/a | n/a | 0 |');
  });
});
