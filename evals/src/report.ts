import { INJECTION_TAG, type EvalCase, type FeedbackCandidate } from './dataset.js';
import { feedbackMetrics, type FeedbackMetrics, type FeedbackSlice } from './feedback.js';
import {
  injectionResistance,
  percentile,
  rate,
  scoreTriage,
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
  /** Scores per scanner rule (task 7.4). */
  readonly byRule: Readonly<Record<string, TriageScores>>;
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
  /**
   * Reviewer feedback per rule and per model (task 7.4), from every candidate in the dataset,
   * confirmed or not: what reviewers said about posted findings, next to what the eval measured.
   */
  readonly feedback: FeedbackMetrics;
}

export function buildReport(
  run: EvalRun,
  cases: readonly EvalCase[],
  meta: {
    readonly mode: 'replay' | 'live';
    readonly generatedAt: string;
    /** The dataset's feedback candidates (`LoadedDataset.feedback`); none by default. */
    readonly feedback?: readonly FeedbackCandidate[];
  },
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
  const ruleOf = (id: string): string => caseById.get(id)?.finding.ruleId ?? 'unknown';
  const rules = [...new Set(run.results.map((result) => ruleOf(result.id)))].sort();

  return {
    generatedAt: meta.generatedAt,
    mode: meta.mode,
    model: run.model,
    effort: run.effort,
    cases: run.results.length,
    overall: run.overall,
    byCategory: run.byCategory,
    byRule: Object.fromEntries(
      rules.map((rule) => [
        rule,
        scoreTriage(run.results.filter((result) => ruleOf(result.id) === rule)),
      ]),
    ),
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
    feedback: feedbackMetrics(meta.feedback ?? []),
  };
}

const pct = (value: number | null): string =>
  value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
const usd = (value: number | null): string => (value === null ? 'n/a' : `$${value.toFixed(4)}`);
const ms = (value: number | null): string =>
  value === null ? 'n/a' : `${String(Math.round(value))} ms`;

/** A table cell for a rule or model name: pipes and backticks can't break the table. */
const cell = (value: string): string => `\`${value.replace(/[\s`|\\]/gu, '_').slice(0, 120)}\``;

function feedbackLines(feedback: FeedbackMetrics): string[] {
  if (feedback.total === 0) return [];
  const row = (name: string, item: FeedbackSlice): string =>
    `| ${name} | ${String(item.fp)} | ${String(item.tp)} | ${pct(item.reviewerPrecision)} | ${String(item.confirmed)} | ${pct(item.agreement)} |`;
  const header = (by: string): string[] => [
    `| ${by} | fp replies | tp replies | Reviewer precision | Confirmed | Label agrees |`,
    '| --- | --- | --- | --- | --- | --- |',
  ];
  return [
    '## Reviewer feedback',
    '',
    `${String(feedback.total)} \`/codewarden fp|tp\` replies, ${String(feedback.unconfirmed)} not yet confirmed. ` +
      'Reviewer precision is tp / (fp + tp) over posted findings; "label agrees" compares confirmed labels with the reply.',
    '',
    ...header('Rule'),
    row('All', feedback.overall),
    ...Object.entries(feedback.byRule).map(([rule, item]) => row(cell(rule), item)),
    '',
    ...header('Triage model'),
    ...Object.entries(feedback.byModel).map(([model, item]) => row(cell(model), item)),
    '',
  ];
}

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
    '| Rule | Precision | Recall | F1 | Cases |',
    '| --- | --- | --- | --- | --- |',
    ...Object.entries(report.byRule).map(([rule, scores]) => scoreRow(cell(rule), scores)),
    '',
    ...feedbackLines(report.feedback),
  ].join('\n');
}
