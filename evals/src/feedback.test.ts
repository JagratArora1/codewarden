import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  caseIdFor,
  DATASET_SCHEMA_VERSION,
  FEEDBACK_TAG,
  isPublishable,
  publishableCases,
  type FeedbackCandidate,
  type FeedbackFile,
} from './dataset.js';
import { feedbackMetrics, importFeedback, type FeedbackRow } from './feedback.js';
import { loadDataset } from './load-dataset.js';
import { scoreTriage } from './metrics.js';
import { buildReport, renderMarkdown } from './report.js';
import type { EvalRun } from './runner.js';
import {
  capture,
  COMMIT_A,
  findingsFrom,
  present,
  sastDraft,
  writeDataset,
} from './test-support/dataset-fixture.js';

const sqli = present(
  findingsFrom([sastDraft('routes/search.js', 12, "db.query('SELECT ' + req.query.q)")])[0],
);

function row(id: number, extra: Partial<FeedbackRow> = {}): FeedbackRow {
  return {
    id,
    findingKey: sqli.id,
    repoFullName: 'octo-org/demo-repo',
    prNumber: 7,
    commitSha: COMMIT_A,
    signal: 'fp',
    reason: 'the input is a constant',
    source: 'reply',
    tool: 'semgrep',
    ruleId: 'codewarden.js.sql-injection',
    triageModel: null,
    createdAt: new Date('2026-11-26T10:00:00Z'),
    ...extra,
  };
}

const confirmed = (
  candidate: FeedbackCandidate,
  isRealVulnerability: boolean,
  capture = 'demo-app',
): FeedbackCandidate => ({
  ...candidate,
  confirmation: {
    confirmedBy: 'Jagrat',
    confirmedAt: '2026-11-27',
    capture,
    isRealVulnerability,
    expectedSeverity: isRealVulnerability ? 'high' : 'info',
    notes: 'Checked the data flow by hand.',
  },
});

describe('importFeedback', () => {
  it('adds one unconfirmed candidate per reply and skips what is already there', () => {
    const first = importFeedback([row(1), row(2, { signal: 'tp' })], undefined);
    expect(first).toMatchObject({ added: 2, alreadyPresent: 0, skipped: 0, exportedIds: [1, 2] });
    expect(first.file.candidates[0]).toEqual({
      findingId: sqli.id,
      provenance: {
        kind: 'reviewer-feedback',
        feedbackId: 1,
        repository: 'octo-org/demo-repo',
        pullRequest: 7,
        commit: COMMIT_A,
        signal: 'fp',
        tool: 'semgrep',
        ruleId: 'codewarden.js.sql-injection',
        model: null,
        receivedAt: '2026-11-26',
      },
      reason: 'the input is a constant',
      confirmation: null,
    });
    const again = importFeedback([row(2), row(3)], first.file);
    expect(again).toMatchObject({ added: 1, alreadyPresent: 1, exportedIds: [2, 3] });
    expect(again.file.candidates.map((c) => c.provenance.feedbackId)).toEqual([1, 2, 3]);
  });

  it('skips reactions and malformed rows, and redacts reasons again', () => {
    // Assembled at runtime so secret scanners stay quiet (CLAUDE.md).
    const token = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
    const result = importFeedback(
      [
        row(1, { source: 'reaction', signal: 'down' }),
        row(2, { findingKey: 'not-an-id' }),
        row(3, { reason: `leaked ${token}` }),
      ],
      undefined,
    );
    expect(result).toMatchObject({ added: 1, skipped: 2, exportedIds: [3] });
    expect(JSON.stringify(result.file)).not.toContain(token);
  });
});

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function datasetWith(candidates: readonly FeedbackCandidate[]): Promise<string> {
  const file: FeedbackFile = {
    schemaVersion: DATASET_SCHEMA_VERSION,
    description: 'Test feedback.',
    candidates: [...candidates],
  };
  const dir = await writeDataset({
    captures: [capture({ kind: 'pinned-app', source: 'demo-app', commit: COMMIT_A }, [sqli])],
    raw: { 'feedback/candidates.json': `${JSON.stringify(file, null, 2)}\n` },
  });
  created.push(dir);
  return dir;
}

describe('feedback candidates in the dataset', () => {
  const [fp, tp] = importFeedback(
    [row(1), row(2, { signal: 'tp', findingKey: 'e'.repeat(32) })],
    undefined,
  ).file.candidates;

  it('keeps unconfirmed candidates out of the cases', async () => {
    const loaded = await loadDataset(await datasetWith([present(fp)]));
    expect(loaded.problems).toEqual([]);
    expect(loaded.cases).toEqual([]);
    expect(loaded.feedback).toHaveLength(1);
    expect(loaded.unlabelled).toHaveLength(1);
  });

  it('joins a confirmed candidate to the dev split, where the eval picks it up', async () => {
    const loaded = await loadDataset(await datasetWith([confirmed(present(fp), false)]));
    expect(loaded.problems).toEqual([]);
    expect(loaded.unlabelled).toEqual([]);
    expect(loaded.cases).toHaveLength(1);
    const [evalCase] = loaded.cases;
    expect(evalCase).toMatchObject({
      id: caseIdFor('demo-app', sqli.id),
      source: { kind: 'pinned-app', repo: 'demo-app', commit: COMMIT_A },
      split: 'dev',
      tags: [FEEDBACK_TAG],
      label: { isRealVulnerability: false, expectedSeverity: 'info', labelledBy: 'Jagrat' },
      provenance: { feedbackId: 1, signal: 'fp' },
    });
    expect(evalCase?.finding).toEqual(sqli);
    // `npm run eval` scores the cases whose labels are publishable.
    expect(loaded.cases.filter((c) => isPublishable(c.label))).toHaveLength(1);
    expect(publishableCases(loaded.cases)).toHaveLength(1);
  });

  it('reports a confirmed candidate whose capture or finding is missing', async () => {
    const loaded = await loadDataset(
      await datasetWith([
        confirmed(present(fp), false, 'no-capture'),
        confirmed(present(tp), true),
      ]),
    );
    expect(loaded.problems).toEqual([
      'feedback/candidates.json: candidates.0.confirmation.capture: no such capture',
      'feedback/candidates.json: candidates.1.findingId: not in capture demo-app',
    ]);
    expect(loaded.cases).toEqual([]);
  });

  it('rejects a confirmation by claude-draft and an fp label with a severity', async () => {
    const base = present(fp);
    const confirmation = {
      confirmedBy: 'Jagrat',
      confirmedAt: '2026-11-27',
      capture: 'demo-app',
      isRealVulnerability: false,
      expectedSeverity: 'info' as const,
      notes: 'Checked the data flow by hand.',
    };
    const loaded = await loadDataset(
      await datasetWith([
        { ...base, confirmation: { ...confirmation, confirmedBy: 'claude-draft' } },
      ]),
    );
    expect(loaded.problems).toEqual([
      expect.stringContaining('candidates.0.confirmation.confirmedBy'),
    ]);
    const severe = await loadDataset(
      await datasetWith([{ ...base, confirmation: { ...confirmation, expectedSeverity: 'high' } }]),
    );
    expect(severe.problems).toEqual([
      expect.stringContaining('candidates.0.confirmation.expectedSeverity'),
    ]);
  });
});

describe('feedbackMetrics and the report (task 7.4)', () => {
  const candidates = importFeedback(
    [
      row(1),
      row(2, { signal: 'tp', triageModel: 'claude-opus-5-5' }),
      row(3, { signal: 'tp', ruleId: null, tool: null }),
    ],
    undefined,
  ).file.candidates;
  const withConfirmed = [confirmed(present(candidates[0]), false), ...candidates.slice(1)];

  it('counts replies, reviewer precision and label agreement per rule and per model', () => {
    const metrics = feedbackMetrics(withConfirmed);
    expect(metrics).toMatchObject({ total: 3, unconfirmed: 2 });
    expect(metrics.overall).toEqual({
      fp: 1,
      tp: 2,
      reviewerPrecision: 2 / 3,
      confirmed: 1,
      agreement: 1,
    });
    expect(metrics.byRule).toEqual({
      'codewarden.js.sql-injection': {
        fp: 1,
        tp: 1,
        reviewerPrecision: 0.5,
        confirmed: 1,
        agreement: 1,
      },
      unknown: { fp: 0, tp: 1, reviewerPrecision: 1, confirmed: 0, agreement: null },
    });
    expect(Object.keys(metrics.byModel)).toEqual(['claude-opus-5-5', 'untriaged']);
    expect(metrics.byModel.untriaged).toMatchObject({ fp: 1, tp: 1 });
  });

  it('adds per-rule scores and the feedback tables to the report', async () => {
    const loaded = await loadDataset(await datasetWith([present(withConfirmed[0])]));
    const results = loaded.cases.map((evalCase) => ({
      id: evalCase.id,
      category: 'sast',
      actual: false,
      predicted: true,
      status: 'triaged',
      verdict: 'true_positive',
      severity: 'high' as const,
      refused: false,
      review: 'app:demo-app',
      fix: undefined,
      costUsd: 0,
      latencyMs: undefined,
    }));
    const run: EvalRun = {
      model: 'claude-opus-5-5',
      effort: 'high',
      results,
      overall: scoreTriage(results),
      byCategory: { sast: scoreTriage(results) },
      costUsd: 0,
      calls: 1,
    };
    const report = buildReport(run, loaded.cases, {
      mode: 'replay',
      generatedAt: '2026-11-26T00:00:00.000Z',
      feedback: withConfirmed,
    });
    expect(report.byRule).toEqual({ [sqli.ruleId]: scoreTriage(results) });
    expect(report.feedback.total).toBe(3);
    const markdown = renderMarkdown(report);
    expect(markdown).toContain('## Reviewer feedback');
    expect(markdown).toContain('| `codewarden.js.sql-injection` | 1 | 1 | 50.0% | 1 | 100.0% |');
    expect(markdown).toContain('| `untriaged` | 1 | 1 | 50.0% | 1 | 100.0% |');
    expect(markdown).not.toContain('the input is a constant');
  });
});
