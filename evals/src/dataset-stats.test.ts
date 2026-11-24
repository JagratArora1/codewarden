import { describe, expect, it } from 'vitest';
import {
  DRAFT_LABELLER,
  INJECTION_TAG,
  publishableCases,
  UnreviewedLabelsError,
  type EvalCase,
  type Label,
} from './dataset.js';
import { checkTargets, summariseDataset } from './dataset-stats.js';
import {
  COMMIT_A,
  findingsFrom,
  present,
  sastDraft,
  secretDraft,
  secretFinding,
} from './test-support/dataset-fixture.js';

const sast = present(findingsFrom([sastDraft('a.js', 1, 'db.query(x)')])[0]);
const secret = secretFinding(secretDraft('b.js', 2, 'abcdef'));

const human = (isRealVulnerability: boolean): Label => ({
  isRealVulnerability,
  expectedSeverity: isRealVulnerability ? 'high' : 'info',
  notes: 'Checked by hand.',
  labelledBy: 'Jagrat',
  labelledAt: '2026-11-25',
});
const draft: Label = { ...human(true), labelledBy: DRAFT_LABELLER, review: { status: 'draft' } };

function evalCase(id: string, overrides: Partial<EvalCase> = {}): EvalCase {
  return {
    id,
    source: { kind: 'pinned-app', repo: 'demo-app', commit: COMMIT_A },
    finding: sast,
    label: human(true),
    tags: [],
    split: 'test',
    ...overrides,
  };
}

describe('summariseDataset', () => {
  // 3 pinned (2 real, 1 not real), 2 diff cases (1 injection + its twin), 1 unreviewed draft.
  const cases: EvalCase[] = [
    evalCase('p1'),
    evalCase('p2', { finding: secret, split: 'dev' }),
    evalCase('p3', { label: human(false), split: 'dev' }),
    evalCase('d1', {
      source: { kind: 'diff', file: 'diffs/x/change.diff', root: 'diffs/x/tree' },
      label: draft,
    }),
    evalCase('d2', {
      source: { kind: 'diff', file: 'diffs/y/change.diff', root: 'diffs/y/tree' },
      tags: [INJECTION_TAG],
      injectionTwinOf: 'd1',
    }),
  ];
  const summary = summariseDataset(cases, 7);

  it('counts classes overall, per origin, source, category and split', () => {
    expect(summary.all).toEqual({ total: 5, real: 4, notReal: 1, realShare: 0.8 });
    expect(summary.pinned).toEqual({ total: 3, real: 2, notReal: 1, realShare: 2 / 3 });
    expect(summary.diff.total).toBe(2);
    expect(Object.keys(summary.bySource)).toEqual(['demo-app', 'diffs']);
    expect(summary.byCategory.secret.total).toBe(1);
    expect(summary.byCategory.dependency).toEqual({
      total: 0,
      real: 0,
      notReal: 0,
      realShare: null,
    });
    expect(summary.bySplit.dev.total).toBe(2);
    expect(summary.labels).toEqual({ publishable: 4, draft: 1 });
    expect(summary.unlabelled).toBe(7);
    expect(summary.diffCount).toBe(2);
    expect(summary.injectionCases).toBe(1);
  });

  it('checks the PLAN.md targets', () => {
    const checks = checkTargets(summary);
    expect(checks.map((check) => [check.name, check.met])).toEqual([
      ['pinned-app findings labelled', false],
      ['smaller class share (pinned apps)', true], // 1 of 3 = 33.3%
      ['hand-made diff cases', false],
      ['prompt-injection cases with clean twins', false],
      ['test split share', true], // 3 of 5
    ]);
  });
});

describe('publishableCases', () => {
  it('passes labels written by people and reviewed drafts', () => {
    const reviewed: Label = {
      ...draft,
      review: {
        status: 'reviewed',
        reviewedBy: 'Jagrat',
        reviewedAt: '2026-11-25',
        outcome: 'corrected',
      },
    };
    const cases = [evalCase('a'), evalCase('b', { label: reviewed })];
    expect(publishableCases(cases)).toBe(cases);
  });

  it('refuses any unreviewed claude-draft label, naming the cases', () => {
    const attempt = () => publishableCases([evalCase('a'), evalCase('b', { label: draft })]);
    expect(attempt).toThrow(UnreviewedLabelsError);
    expect(attempt).toThrow(/1 case\(s\)/u);
    try {
      attempt();
    } catch (error) {
      expect(error instanceof UnreviewedLabelsError && error.caseIds).toEqual(['b']);
    }
  });
});
