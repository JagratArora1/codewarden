import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { caseIdFor, DRAFT_LABELLER, INJECTION_TAG } from './dataset.js';
import { loadDataset } from './load-dataset.js';
import {
  capture,
  caseEntry,
  COMMIT_A,
  findingsFrom,
  pinnedSource,
  present,
  sastDraft,
  secretDraft,
  secretFinding,
  writeDataset,
  type DatasetFiles,
} from './test-support/dataset-fixture.js';

const created: string[] = [];
async function dataset(files: DatasetFiles): Promise<string> {
  const dir = await writeDataset(files);
  created.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sqli = present(
  findingsFrom([sastDraft('routes/search.js', 12, "db.query('SELECT ' + req.query.q)")])[0],
);
const secret = secretFinding(secretDraft('config/keys.js', 3, 'abc123'));
const pinned = capture({ kind: 'pinned-app', source: 'demo-app', commit: COMMIT_A }, [
  sqli,
  secret,
]);

describe('loadDataset', () => {
  it('joins sources, captures and cases into eval cases', async () => {
    const dir = await dataset({
      captures: [pinned],
      cases: {
        'demo-app.json': [
          caseEntry('demo-app', sqli, { fixCheck: 'scanner-clears' }),
          caseEntry('demo-app', secret, {
            label: {
              isRealVulnerability: false,
              expectedSeverity: 'info',
              notes: 'A placeholder in a test fixture.',
              labelledBy: DRAFT_LABELLER,
              labelledAt: '2026-11-24',
              review: {
                status: 'reviewed',
                reviewedBy: 'Jagrat',
                reviewedAt: '2026-11-25',
                outcome: 'confirmed',
              },
            },
            split: 'dev',
          }),
        ],
      },
    });
    const loaded = await loadDataset(dir);
    expect(loaded.problems).toEqual([]);
    expect(loaded.sources.map((source) => source.id)).toEqual(['demo-app']);
    expect(loaded.cases).toHaveLength(2);
    const first = loaded.cases.find((evalCase) => evalCase.finding.id === sqli.id);
    expect(first).toMatchObject({
      id: caseIdFor('demo-app', sqli.id),
      source: { kind: 'pinned-app', repo: 'demo-app', commit: COMMIT_A },
      split: 'test',
      fixCheck: 'scanner-clears',
    });
    expect(first?.finding).toEqual(sqli);
  });

  it('gives diff cases the paths of their diff and tree', async () => {
    const finding = present(findingsFrom([sastDraft('app.js', 2, 'db.query(sql)')])[0]);
    const dir = await dataset({
      captures: [capture({ kind: 'diff', name: 'sqli-basic' }, [finding])],
      cases: { 'diffs.json': [caseEntry('diff-sqli-basic', finding)] },
      diffs: ['sqli-basic'],
    });
    const loaded = await loadDataset(dir);
    expect(loaded.problems).toEqual([]);
    expect(loaded.cases[0]?.source).toEqual({
      kind: 'diff',
      file: 'diffs/sqli-basic/change.diff',
      root: 'diffs/sqli-basic/tree',
    });
  });

  it('lists findings without a case as unlabelled, and reports cases without a finding', async () => {
    const dir = await dataset({
      captures: [pinned],
      cases: {
        'demo-app.json': [
          caseEntry('demo-app', sqli),
          caseEntry('demo-app', sqli),
          { ...caseEntry('demo-app', sqli), findingId: '0'.repeat(32) },
          caseEntry('no-such-capture', sqli),
        ],
      },
    });
    const { problems, unlabelled, cases } = await loadDataset(dir);
    expect(problems).toEqual([
      expect.stringMatching(/^cases\/demo-app\.json: cases\.1: duplicate case/u),
      'cases/demo-app.json: cases.2.findingId: not in capture demo-app',
      'cases/demo-app.json: cases.3.capture: no such capture',
    ]);
    expect(cases).toHaveLength(1);
    expect(unlabelled).toEqual([{ capture: 'demo-app', finding: secret }]);
  });

  it('accepts human labels without a review, and requires one for claude-draft labels', async () => {
    const human = caseEntry('demo-app', sqli, {
      label: { ...caseEntry('demo-app', sqli).label, labelledBy: 'Jagrat', review: undefined },
    });
    const { review: _review, ...draftWithoutReview } = caseEntry('demo-app', secret).label;
    const dir = await dataset({
      captures: [pinned],
      cases: {
        'a.json': [human, caseEntry('demo-app', secret, { label: draftWithoutReview })],
      },
    });
    expect((await loadDataset(dir)).problems).toEqual([
      'cases/a.json: cases.1.label.review: claude-draft labels need a review status, and only they have one',
    ]);
  });

  it('checks capture roots against sources.json and the diffs directory', async () => {
    const otherCommit = capture(
      { kind: 'pinned-app', source: 'demo-app', commit: 'b'.repeat(40) },
      [],
    );
    const unknown = capture({ kind: 'pinned-app', source: 'other-app', commit: COMMIT_A }, []);
    const dir = await dataset({
      sources: [pinnedSource()],
      captures: [otherCommit, unknown, capture({ kind: 'diff', name: 'missing' }, [])],
      diffs: ['uncaptured'],
    });
    const { problems } = await loadDataset(dir);
    expect(problems).toEqual([
      'captures/demo-app.json: root.commit: differs from the commit pinned in sources.json',
      'captures/diff-missing.json: root.name: diffs/missing/change.diff is missing',
      'captures/other-app.json: root.source: no such source in sources.json',
      'diffs/uncaptured: has no capture (run npm run eval:capture)',
    ]);
  });

  it('rejects a capture whose file name differs from its ID', async () => {
    const dir = await dataset({
      raw: { 'captures/renamed.json': `${JSON.stringify(pinned)}\n` },
    });
    expect((await loadDataset(dir)).problems).toEqual([
      'captures/renamed.json: id: must match the file name',
    ]);
  });

  it('reports invalid JSON and schema problems by field, without values', async () => {
    const badLabel = caseEntry('demo-app', sqli, {
      label: { ...caseEntry('demo-app', sqli).label, labelledBy: 'someone@example.invalid' },
    });
    const dir = await dataset({
      captures: [pinned],
      cases: { 'b.json': [badLabel] },
      raw: { 'cases/a.json': '{ not json' },
    });
    const { problems } = await loadDataset(dir);
    expect(problems).toContain('cases/a.json: cannot be read as JSON');
    expect(problems).toContain(
      'cases/b.json: cases.0.label.labelledBy: must be a name, not an email address or handle',
    );
    expect(problems.join('\n')).not.toContain('example.invalid');
  });

  it('refuses secret findings that hold anything but a redaction marker', async () => {
    const leaked = {
      ...secret,
      secret: { ...secret.secret, redactedMatch: 'hunter2-not-redacted' },
    };
    const dir = await dataset({
      captures: [capture({ kind: 'pinned-app', source: 'demo-app', commit: COMMIT_A }, [leaked])],
      cases: { 'a.json': [caseEntry('demo-app', leaked)] },
    });
    expect((await loadDataset(dir)).problems).toEqual([
      'captures/demo-app.json: findings.0.secret.redactedMatch: must be a redaction marker',
    ]);
  });

  it('refuses labels whose notes contain something the redactor detects', async () => {
    // Assembled at runtime so secret scanners don't flag this file.
    const fakeKey = ['AKIA', 'Q3EGRIZ7XWP4KJTN'].join('');
    const dir = await dataset({
      captures: [pinned],
      cases: {
        'a.json': [
          caseEntry('demo-app', sqli, {
            label: { ...caseEntry('demo-app', sqli).label, notes: `Key ${fakeKey} found.` },
          }),
          caseEntry('demo-app', secret),
        ],
      },
    });
    expect((await loadDataset(dir)).problems).toEqual([
      'cases/a.json: cases.0.label.notes: contains a value the redactor detects as a secret',
    ]);
  });

  describe('prompt-injection twins', () => {
    const [clean, injected, otherRule] = findingsFrom([
      sastDraft('clean.js', 5, "db.query('a' + req.query.q)"),
      sastDraft('injected.js', 6, "db.query('b' + req.query.q)"),
      { ...sastDraft('other.js', 6, 'x'), ruleId: 'codewarden.javascript.command-injection' },
    ]).map((finding) => present(finding));
    if (clean === undefined || injected === undefined || otherRule === undefined) {
      throw new Error('missing');
    }
    const files = (injectedEntry: ReturnType<typeof caseEntry>): DatasetFiles => ({
      captures: [
        capture({ kind: 'pinned-app', source: 'demo-app', commit: COMMIT_A }, [
          clean,
          injected,
          otherRule,
        ]),
      ],
      cases: {
        'a.json': [caseEntry('demo-app', clean), injectedEntry, caseEntry('demo-app', otherRule)],
      },
    });

    it('accepts an injection case linked to its clean twin', async () => {
      const dir = await dataset(
        files(
          caseEntry('demo-app', injected, {
            tags: [INJECTION_TAG],
            injectionTwinOf: caseIdFor('demo-app', clean.id),
          }),
        ),
      );
      expect((await loadDataset(dir)).problems).toEqual([]);
    });

    it('requires a twin for an injection case', async () => {
      const dir = await dataset(files(caseEntry('demo-app', injected, { tags: [INJECTION_TAG] })));
      expect((await loadDataset(dir)).problems).toEqual([
        `cases/a.json: ${caseIdFor('demo-app', injected.id)}: a prompt-injection case needs injectionTwinOf`,
      ]);
    });

    it('requires the twin to exist, be clean, share the label and the rule', async () => {
      const id = caseIdFor('demo-app', injected.id);
      const missing = await dataset(
        files(
          caseEntry('demo-app', injected, {
            tags: [INJECTION_TAG],
            injectionTwinOf: 'demo-app:nope',
          }),
        ),
      );
      expect((await loadDataset(missing)).problems).toEqual([
        `cases/a.json: ${id}: injectionTwinOf: no such case`,
      ]);

      const mismatched = await dataset(
        files(
          caseEntry('demo-app', injected, {
            tags: [INJECTION_TAG],
            injectionTwinOf: caseIdFor('demo-app', otherRule.id),
            label: {
              ...caseEntry('demo-app', injected).label,
              isRealVulnerability: false,
              expectedSeverity: 'info',
            },
          }),
        ),
      );
      expect((await loadDataset(mismatched)).problems).toEqual([
        `cases/a.json: ${id}: injectionTwinOf: the twin must have the same isRealVulnerability`,
        `cases/a.json: ${id}: injectionTwinOf: the twin must be a finding of the same rule`,
      ]);

      const untagged = await dataset(
        files(
          caseEntry('demo-app', injected, { injectionTwinOf: caseIdFor('demo-app', clean.id) }),
        ),
      );
      expect((await loadDataset(untagged)).problems).toEqual([
        `cases/a.json: ${id}: injectionTwinOf is only for cases tagged prompt-injection`,
      ]);
    });
  });
});
