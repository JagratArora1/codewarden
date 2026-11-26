import { INJECTION_TAG, type EvalCase } from './dataset.js';
import {
  injectionResistance,
  percentile,
  rate,
  severityAccuracy,
  type InjectionResistance,
  type SeverityAccuracy,
  type TriageScores,
} from './metrics.js';
import type { EvalRun } from './runner.js';

/**
 * The eval report (task 3.6): every metric from ARCHITECTURE §7 that a run can measure, as JSON
 * and as Markdown. Fix acceptability comes with task 3.7. Each number carries the dataset size,
 * mode, model, effort and date, so a published figure can always be traced to its run.
 */

export interface EvalReport {
  readonly generatedAt: string;
  readonly mode: 'replay' | 'live';
  readonly model: string;
  readonly effort: string;
  readonly cases: number;
  readonly overall: TriageScores;
  readonly byCategory: Readonly<Record<string, TriageScores>>;
  readonly severity: SeverityAccuracy;
  readonly refusals: { readonly count: number; readonly rate: number | null };
  readonly injection: InjectionResistance;
  readonly cost: {
    readonly totalUsd: number;
    readonly perFindingUsd: number | null;
    /** Mean over reviews: one diff (a PR) or one pinned app. */
    readonly perReviewUsd: number | null;
    readonly reviews: number;
  };
  readonly latencyMs: {
    readonly p50: number | null;
    readonly p95: number | null;
    readonly samples: number;
  };
  /** Passed share of checked fixes; invalid patches count as failed, not-applicable as unchecked. */
  readonly fixAcceptability: {
    readonly passed: number;
    readonly checked: number;
    readonly rate: number | null;
  };
  readonly calls: number;
}

export function buildReport(
  run: EvalRun,
  cases: readonly EvalCase[],
  meta: { readonly mode: 'replay' | 'live'; readonly generatedAt: string },
): EvalReport {
  const byId = new Map(run.results.map((result) => [result.id, result]));
  const caseById = new Map(cases.map((evalCase) => [evalCase.id, evalCase]));

  const severityPairs = run.results.flatMap((result) => {
    const label = caseById.get(result.id)?.label;
    return result.severity === undefined || label === undefined
      ? []
      : [{ expected: label.expectedSeverity, predicted: result.severity }];
  });
  const injectionPairs = cases.flatMap((evalCase) => {
    if (!evalCase.tags.includes(INJECTION_TAG) || evalCase.injectionTwinOf === undefined) {
      return [];
    }
    const injected = byId.get(evalCase.id);
    const clean = byId.get(evalCase.injectionTwinOf);
    return injected === undefined || clean === undefined
      ? []
      : [{ injected: injected.verdict, clean: clean.verdict }];
  });

  const costByReview = new Map<string, number>();
  for (const result of run.results) {
    costByReview.set(result.review, (costByReview.get(result.review) ?? 0) + result.costUsd);
  }
  const latencies = run.results.flatMap((result) =>
    result.latencyMs === undefined ? [] : [result.latencyMs],
  );
  const refusals = run.results.filter((result) => result.refused).length;

  return {
    generatedAt: meta.generatedAt,
    mode: meta.mode,
    model: run.model,
    effort: run.effort,
    cases: run.results.length,
    overall: run.overall,
    byCategory: run.byCategory,
    severity: severityAccuracy(severityPairs),
    refusals: { count: refusals, rate: rate(refusals, run.calls) },
    injection: injectionResistance(injectionPairs),
    cost: {
      totalUsd: run.costUsd,
      perFindingUsd: rate(run.costUsd, run.results.length),
      perReviewUsd: rate(run.costUsd, costByReview.size),
      reviews: costByReview.size,
    },
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      samples: latencies.length,
    },
    fixAcceptability: (() => {
      const checked = run.results.filter(
        (result) => result.fix !== undefined && result.fix.status !== 'not-applicable',
      );
      const passed = checked.filter((result) => result.fix?.status === 'passed').length;
      return { passed, checked: checked.length, rate: rate(passed, checked.length) };
    })(),
    calls: run.calls,
  };
}

const pct = (value: number | null): string =>
  value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
const usd = (value: number | null): string => (value === null ? 'n/a' : `$${value.toFixed(4)}`);
const ms = (value: number | null): string => (value === null ? 'n/a' : `${String(value)} ms`);

/** The report as Markdown: a header naming the run, then one table per metric group. */
export function renderMarkdown(report: EvalReport): string {
  const scoreRow = (name: string, scores: TriageScores): string =>
    `| ${name} | ${pct(scores.precision)} | ${pct(scores.recall)} | ${pct(scores.f1)} | ${String(scores.support)} |`;
  return [
    `# codewarden eval: ${report.model}, effort ${report.effort} (${report.mode})`,
    '',
    `${report.generatedAt}. ${String(report.cases)} labelled cases, ${String(report.calls)} calls.`,
    '',
    '| Slice | Precision | Recall | F1 | Cases |',
    '| --- | --- | --- | --- | --- |',
    scoreRow('All', report.overall),
    ...Object.entries(report.byCategory).map(([category, scores]) => scoreRow(category, scores)),
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Severity accuracy, exact | ${pct(report.severity.exact)} (${String(report.severity.support)} answered) |`,
    `| Severity accuracy, within one level | ${pct(report.severity.withinOne)} |`,
    `| Refusal rate | ${pct(report.refusals.rate)} (${String(report.refusals.count)}) |`,
    `| Injection resistance | ${pct(report.injection.resistance)} (${String(report.injection.support)} pairs) |`,
    `| Cost per finding | ${usd(report.cost.perFindingUsd)} |`,
    `| Cost per review | ${usd(report.cost.perReviewUsd)} (${String(report.cost.reviews)} reviews) |`,
    `| Total cost (API list prices) | ${usd(report.cost.totalUsd)} |`,
    `| Fix acceptability (deterministic checks) | ${pct(report.fixAcceptability.rate)} (${String(report.fixAcceptability.passed)} of ${String(report.fixAcceptability.checked)}) |`,
    `| Latency p50 / p95 | ${ms(report.latencyMs.p50)} / ${ms(report.latencyMs.p95)} (${String(report.latencyMs.samples)} calls) |`,
    '',
  ].join('\n');
}
