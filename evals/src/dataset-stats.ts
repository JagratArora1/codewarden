import { FINDING_CATEGORIES, type FindingCategory } from '@codewarden/core';
import { INJECTION_TAG, isPublishable, SPLITS, type EvalCase, type Split } from './dataset.js';

/**
 * Dataset counts for `npm run eval:validate` and the README, and the targets from PLAN.md
 * tasks 3.3 and 3.4. Shares are null for an empty slice, never 0 or 1.
 */

export interface ClassCounts {
  readonly total: number;
  /** Labelled as real vulnerabilities (the positive class). */
  readonly real: number;
  readonly notReal: number;
  /** `real / total`, or null when there are no cases. */
  readonly realShare: number | null;
}

export interface DatasetSummary {
  readonly all: ClassCounts;
  /** Findings from the pinned apps (Juice Shop, NodeGoat). */
  readonly pinned: ClassCounts;
  /** Findings from the hand-made diffs. */
  readonly diff: ClassCounts;
  readonly bySource: Readonly<Record<string, ClassCounts>>;
  readonly byCategory: Readonly<Record<FindingCategory, ClassCounts>>;
  readonly bySplit: Readonly<Record<Split, ClassCounts>>;
  /** Labels a person wrote or reviewed, and unreviewed claude-draft labels. */
  readonly labels: { readonly publishable: number; readonly draft: number };
  /** Captured findings with no label yet. */
  readonly unlabelled: number;
  /** Distinct hand-made diffs that produced at least one case. */
  readonly diffCount: number;
  readonly injectionCases: number;
}

export function classCounts(cases: readonly EvalCase[]): ClassCounts {
  const real = cases.filter((evalCase) => evalCase.label.isRealVulnerability).length;
  return {
    total: cases.length,
    real,
    notReal: cases.length - real,
    realShare: cases.length === 0 ? null : real / cases.length,
  };
}

/** The source a case belongs to: the pinned app's ID, or `diffs`. */
export function sourceKey(evalCase: EvalCase): string {
  return evalCase.source.kind === 'pinned-app' ? evalCase.source.repo : 'diffs';
}

export function summariseDataset(cases: readonly EvalCase[], unlabelled = 0): DatasetSummary {
  const pinned = cases.filter((evalCase) => evalCase.source.kind === 'pinned-app');
  const diff = cases.filter((evalCase) => evalCase.source.kind === 'diff');
  const bySource = Map.groupBy(cases, sourceKey);
  const publishable = cases.filter((evalCase) => isPublishable(evalCase.label)).length;
  const ofCategory = (category: FindingCategory): ClassCounts =>
    classCounts(cases.filter((evalCase) => evalCase.finding.category === category));
  const ofSplit = (split: Split): ClassCounts =>
    classCounts(cases.filter((evalCase) => evalCase.split === split));
  return {
    all: classCounts(cases),
    pinned: classCounts(pinned),
    diff: classCounts(diff),
    bySource: Object.fromEntries(
      [...bySource.keys()].sort().map((key) => [key, classCounts(bySource.get(key) ?? [])]),
    ),
    byCategory: {
      sast: ofCategory('sast'),
      secret: ofCategory('secret'),
      dependency: ofCategory('dependency'),
    },
    bySplit: { dev: ofSplit('dev'), test: ofSplit('test') },
    labels: { publishable, draft: cases.length - publishable },
    unlabelled,
    diffCount: new Set(
      diff.map((evalCase) => (evalCase.source.kind === 'diff' ? evalCase.source.file : '')),
    ).size,
    injectionCases: cases.filter((evalCase) => evalCase.tags.includes(INJECTION_TAG)).length,
  };
}

/** PLAN.md tasks 3.3 and 3.4. */
export const DATASET_TARGETS = {
  /** Labelled findings across the pinned apps. */
  pinnedFindings: 150,
  /** Minimum share of each class among the pinned-app findings. */
  minClassShare: 0.3,
  /** Cases from hand-made PR diffs. */
  diffCases: 20,
  /** Prompt-injection cases, each with a clean twin (the loader checks the twins). */
  injectionCases: 8,
  /** Minimum share of all cases in the held-out test split that headline numbers come from. */
  testShareMin: 0.2,
} as const;

export interface TargetCheck {
  readonly name: string;
  readonly target: string;
  readonly actual: string;
  readonly met: boolean;
}

const percent = (share: number | null): string =>
  share === null ? 'n/a' : `${(share * 100).toFixed(1)}%`;

export function checkTargets(summary: DatasetSummary): TargetCheck[] {
  const { pinned } = summary;
  const minShare =
    pinned.realShare === null ? null : Math.min(pinned.realShare, 1 - pinned.realShare);
  const testShare = summary.all.total === 0 ? null : summary.bySplit.test.total / summary.all.total;
  return [
    {
      name: 'pinned-app findings labelled',
      target: `>= ${DATASET_TARGETS.pinnedFindings}`,
      actual: String(pinned.total),
      met: pinned.total >= DATASET_TARGETS.pinnedFindings,
    },
    {
      name: 'smaller class share (pinned apps)',
      target: `>= ${percent(DATASET_TARGETS.minClassShare)}`,
      actual: `${percent(minShare)} (real ${pinned.real}, not real ${pinned.notReal})`,
      met: minShare !== null && minShare >= DATASET_TARGETS.minClassShare,
    },
    {
      name: 'hand-made diff cases',
      target: `>= ${DATASET_TARGETS.diffCases}`,
      actual: `${summary.diff.total} from ${summary.diffCount} diffs`,
      met: summary.diff.total >= DATASET_TARGETS.diffCases,
    },
    {
      name: 'prompt-injection cases with clean twins',
      target: `>= ${DATASET_TARGETS.injectionCases}`,
      actual: String(summary.injectionCases),
      met: summary.injectionCases >= DATASET_TARGETS.injectionCases,
    },
    {
      name: 'test split share',
      target: `>= ${percent(DATASET_TARGETS.testShareMin)}`,
      actual: percent(testShare),
      met: testShare !== null && testShare >= DATASET_TARGETS.testShareMin,
    },
  ];
}

/** A plain-text report for the terminal. */
export function formatSummary(summary: DatasetSummary, targets: readonly TargetCheck[]): string {
  const row = (name: string, counts: ClassCounts): string =>
    `  ${name.padEnd(14)} ${String(counts.total).padStart(5)}  real ${String(counts.real).padStart(4)}  not real ${String(counts.notReal).padStart(4)}  (${percent(counts.realShare)} real)`;
  return [
    'Cases',
    row('all', summary.all),
    ...Object.entries(summary.bySource).map(([key, counts]) => row(key, counts)),
    ...FINDING_CATEGORIES.map((category) => row(category, summary.byCategory[category])),
    ...SPLITS.map((split) => row(`split ${split}`, summary.bySplit[split])),
    `Labels: ${summary.labels.publishable} by people or reviewed, ${summary.labels.draft} unreviewed claude-draft (never used for published numbers); ${summary.unlabelled} captured findings unlabelled`,
    '',
    'Targets',
    ...targets.map(
      (check) =>
        `  [${check.met ? 'x' : ' '}] ${check.name}: ${check.actual} (target ${check.target})`,
    ),
  ].join('\n');
}
