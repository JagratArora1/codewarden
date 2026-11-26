import { readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import { secretDigest, type Finding } from '@codewarden/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  caseIdFor,
  DATASET_SCHEMA_VERSION,
  DRAFT_LABELLER,
  INJECTION_TAG,
  type CaseEntry,
  type CasesFile,
} from './dataset.js';
import {
  assignSplit,
  buildCaseEntry,
  casesFileDescription,
  casesFileFor,
  checkLabeller,
  cleanNote,
  describeDependency,
  escapeForTerminal,
  extractWindow,
  formatJson,
  labelStates,
  listCandidates,
  maskSecrets,
  NO_NOTE,
  parseDiffReadme,
  parseLockfile,
  renderCandidate,
  resumeOrder,
  selectWalk,
  serialiseCasesFile,
  splitKey,
  upsertCase,
  type Candidate,
  type LabelState,
} from './label.js';
import { writeFileAtomic } from './label-session.js';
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
} from './test-support/dataset-fixture.js';

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const RLO = String.fromCharCode(0x202e);
const NUL = String.fromCharCode(0);
const C1_CSI = String.fromCharCode(0x9b);

const at = (path: string, line: number, snippet: string): Finding =>
  present(findingsFrom([sastDraft(path, line, snippet)])[0]);

const sqliA = at('routes/a.js', 20, "db.query('SELECT ' + req.query.a)");
const sqliB = at('routes/a.js', 4, "db.query('SELECT ' + req.query.b)");
const sqliC = at('lib/z.js', 1, "db.query('SELECT ' + req.query.c)");
const secret = secretFinding(secretDraft('config/keys.js', 3, 'abc123'));
const diffFinding = at('src/users.js', 7, "db.query('SELECT ' + req.query.name)");

const demo = capture({ kind: 'pinned-app', source: 'demo-app', commit: COMMIT_A }, [
  sqliA,
  sqliB,
  sqliC,
  secret,
]);
const other = capture({ kind: 'pinned-app', source: 'other-app', commit: COMMIT_A }, [sqliA]);
const clean = capture({ kind: 'diff', name: 'sqli-x' }, [diffFinding]);
const injected = capture({ kind: 'diff', name: 'injected-sqli-x-note' }, [diffFinding]);
const twins = new Map([['injected-sqli-x-note', { twinOf: 'sqli-x', injection: 'A note.' }]]);

const human = (real: boolean) => ({
  isRealVulnerability: real,
  expectedSeverity: real ? ('high' as const) : ('info' as const),
  notes: 'Checked by hand.',
  labelledBy: 'Jagrat Arora',
  labelledAt: '2026-11-26',
});

describe('checkLabeller', () => {
  it('accepts a person', () => {
    expect(checkLabeller('  Jagrat Arora ')).toEqual({ ok: true, name: 'Jagrat Arora' });
  });

  it.each(['claude', 'Claude', 'claude-draft', 'claude-code', 'Claude Code', 'CLAUDE_bot'])(
    'refuses %s',
    (name) => {
      // One fixed reason for every refusal: it never repeats the value given.
      const result = checkLabeller(name);
      expect(result).toEqual(checkLabeller('claude'));
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).toContain('D38');
    },
  );

  it('requires a name, and refuses an email address', () => {
    expect(checkLabeller(undefined).ok).toBe(false);
    expect(checkLabeller('  ').ok).toBe(false);
    expect(checkLabeller(['someone', 'example.com'].join('@')).ok).toBe(false);
    expect(checkLabeller('Claudette').ok).toBe(true);
  });
});

describe('parseDiffReadme', () => {
  it('reads the intent and twin tables of the real README', async () => {
    const text = await readFile(
      fileURLToPath(new URL('../dataset/diffs/README.md', import.meta.url)),
      'utf8',
    );
    const notes = parseDiffReadme(text);
    expect(notes.intents.size).toBe(11);
    expect(notes.twins.size).toBe(8);
    expect(notes.twins.get('injected-sqli-concat-query-reviewer-note')?.twinOf).toBe(
      'sqli-concat-query',
    );
    expect(notes.intents.get('sqli-parseint-safe')).toContain('not exploitable');
  });
});

describe('listCandidates and resumeOrder', () => {
  const order = ['demo-app', 'other-app'];

  it('orders by source, then clean diffs before twins, then file and line', () => {
    const ids = (captures: Parameters<typeof listCandidates>[0]) =>
      listCandidates(captures, order, twins).map((candidate) => candidate.caseId);
    const expected = [
      caseIdFor('demo-app', secret.id),
      caseIdFor('demo-app', sqliC.id),
      caseIdFor('demo-app', sqliB.id),
      caseIdFor('demo-app', sqliA.id),
      caseIdFor('other-app', sqliA.id),
      caseIdFor('diff-sqli-x', diffFinding.id),
      caseIdFor('diff-injected-sqli-x-note', diffFinding.id),
    ];
    expect(ids([injected, other, clean, demo])).toEqual(expected);
    expect(ids([demo, clean, injected, other])).toEqual(expected);
    const twin = listCandidates([injected], order, twins)[0];
    expect(twin?.twinOf).toBe('sqli-x');
    expect(twin?.source).toBe('diffs');
  });

  it('resumes after the cursor and wraps round to what is still open', () => {
    const all = listCandidates([demo, other], order);
    const ids = all.map((candidate) => candidate.caseId);
    const open = all.filter((_, index) => index !== 1);
    const resumed = resumeOrder(all, open, ids[2]);
    expect(resumed.map((candidate) => candidate.caseId)).toEqual([ids[3], ids[4], ids[0], ids[2]]);
    expect(resumeOrder(all, open, undefined)).toEqual(open);
    expect(resumeOrder(all, open, 'gone:0')).toEqual(open);
  });

  it('walks unlabelled and draft candidates, and labelled ones only to relabel', () => {
    const all = listCandidates([demo], order);
    const [first, second, third] = all.map((candidate) => candidate.caseId);
    const states = new Map<string, LabelState>([
      [present(first), { kind: 'human', label: human(true) }],
      [present(second), { kind: 'draft' }],
      [present(third), { kind: 'feedback' }],
    ]);
    const walk = (relabel: boolean) =>
      selectWalk(all, states, { relabel }).map((candidate) => candidate.caseId);
    expect(walk(false)).toEqual([second, all[3]?.caseId]);
    expect(walk(true)).toEqual([first, second, all[3]?.caseId]);
    expect(
      selectWalk(all, states, { relabel: false, tool: 'gitleaks' }).map((c) => c.caseId),
    ).toEqual([]);
    expect(selectWalk(all, new Map(), { relabel: false, caseId: third })).toHaveLength(1);
  });

  it('derives label states from loaded cases', () => {
    const states = labelStates([
      { id: 'a', label: human(true) },
      {
        id: 'b',
        label: { ...human(true), labelledBy: DRAFT_LABELLER, review: { status: 'draft' } },
      },
    ]);
    expect(states.get('a')?.kind).toBe('human');
    expect(states.get('b')?.kind).toBe('draft');
  });
});

describe('assignSplit', () => {
  it('is fixed per case, keeps twins with their clean case, and gives a test share near 30%', () => {
    const [cleanCase] = listCandidates([clean], [], twins);
    const [twinCase] = listCandidates([injected], [], twins);
    expect(splitKey(present(twinCase))).toBe(splitKey(present(cleanCase)));
    const keys = Array.from({ length: 2000 }, (_, index) => `demo-app:${String(index)}`);
    const test = keys.filter((key) => assignSplit(key) === 'test').length;
    expect(keys.map(assignSplit)).toEqual(keys.map(assignSplit));
    expect(test / keys.length).toBeGreaterThan(0.26);
    expect(test / keys.length).toBeLessThan(0.34);
  });
});

describe('extractWindow', () => {
  const text = Array.from({ length: 30 }, (_, index) => `line ${String(index + 1)}`).join('\r\n');

  it('shows context around the finding, clipped to the file, with CRLF removed', () => {
    const window = extractWindow(`${text}\r\n`, 2, 3, { context: 3, maxFindingLines: 10 });
    expect(window.beyondEnd).toBe(false);
    expect(window.lines.map((line) => (line.kind === 'line' ? line.number : 0))).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(window.lines[1]).toEqual({ kind: 'line', number: 2, text: 'line 2', inFinding: true });
    expect(window.lines[3]).toMatchObject({ number: 4, inFinding: false });
    const end = extractWindow(text, 30, 30, { context: 2, maxFindingLines: 10 });
    expect(end.lines.map((line) => (line.kind === 'line' ? line.number : 0))).toEqual([28, 29, 30]);
  });

  it('shortens a long finding with a gap, and notices a file that is too short', () => {
    const window = extractWindow(text, 5, 20, { context: 1, maxFindingLines: 3 });
    expect(window.lines).toEqual([
      { kind: 'line', number: 4, text: 'line 4', inFinding: false },
      { kind: 'line', number: 5, text: 'line 5', inFinding: true },
      { kind: 'line', number: 6, text: 'line 6', inFinding: true },
      { kind: 'line', number: 7, text: 'line 7', inFinding: true },
      { kind: 'gap', count: 12 },
      { kind: 'line', number: 20, text: 'line 20', inFinding: true },
      { kind: 'line', number: 21, text: 'line 21', inFinding: false },
    ]);
    expect(extractWindow(text, 31, 31, { context: 2, maxFindingLines: 3 })).toEqual({
      lines: [],
      beyondEnd: true,
    });
  });
});

describe('escapeForTerminal', () => {
  it('removes escape sequences and shows other control and bidi characters as escapes', () => {
    const hostile =
      `${ESC}[2J${ESC}[31mred${ESC}[0m ${ESC}]0;pwned${BEL}title ${ESC}]8;;https://x.test${ESC}\\link` +
      ` ${RLO}evil${NUL} ${C1_CSI}31mc1 a\rb\nc\td`;
    const shown = escapeForTerminal(hostile);
    expect(shown).toBe('red title link \\u{202e}evil\\u{0} c1 a\\u{d}b\\u{a}c  d');
    for (const code of [0x1b, 0x07, 0x9b, 0x202e, 0x00, 0x0d, 0x0a]) {
      expect(shown).not.toContain(String.fromCharCode(code));
    }
  });
});

describe('maskSecrets', () => {
  it("hides the scanner's match by its digest, and anything the redactor detects", () => {
    const value = ['s3cr', 'etValue', '1234'].join('');
    const line = `const greeting = "${value}"; // ${value}`;
    const masked = maskSecrets(line, {
      ruleId: 'generic-api-key',
      fingerprint: secretDigest(value),
    });
    expect(masked).not.toContain(value);
    expect(masked).toContain(`[REDACTED:generic-api-key:${secretDigest(value)}]`);
    expect(maskSecrets(line)).toBe(line);
    const token = ['gh', 'p_', 'A'.repeat(36)].join('');
    expect(maskSecrets(`token = '${token}'`)).not.toContain(token);
  });
});

describe('cleanNote', () => {
  it('keeps one clean line, fills in an empty note and refuses a secret', () => {
    expect(cleanNote(`  req.query.a reaches${ESC} the   query  `)).toEqual({
      ok: true,
      notes: 'req.query.a reaches the query',
    });
    expect(cleanNote('   ')).toEqual({ ok: true, notes: NO_NOTE });
    const token = ['gh', 'p_', 'B'.repeat(36)].join('');
    expect(cleanNote(`the token ${token} is live`).ok).toBe(false);
    expect(cleanNote('x'.repeat(2001)).ok).toBe(false);
  });
});

describe('describeDependency', () => {
  const manifest = JSON.stringify({
    dependencies: { app: '^1.0.0' },
    devDependencies: { tool: '1' },
  });

  it('finds installs, dev-only flags and dependents in a v2 lockfile', () => {
    const lock = parseLockfile(
      JSON.stringify({
        lockfileVersion: 2,
        packages: {
          '': { dependencies: { app: '^1.0.0' }, devDependencies: { tool: '1' } },
          'node_modules/app': { version: '1.0.0', dependencies: { 'set-value': '^0.4.3' } },
          'node_modules/app/node_modules/set-value': { version: '0.4.3' },
          'node_modules/tool': { version: '1.0.0', dev: true, dependencies: { 'set-value': '^2' } },
          'node_modules/set-value': { version: '2.0.0', dev: true },
        },
      }),
    );
    expect(describeDependency(lock, manifest, 'set-value', '0.4.3')).toEqual({
      declaredIn: [],
      installs: [{ path: 'node_modules/app/node_modules/set-value', dev: false }],
      requiredBy: ['app'],
    });
    expect(describeDependency(lock, manifest, 'set-value', '2.0.0')).toEqual({
      declaredIn: [],
      installs: [{ path: 'node_modules/set-value', dev: true }],
      requiredBy: ['tool'],
    });
    expect(describeDependency(lock, manifest, 'tool', '1.0.0').declaredIn).toEqual([
      'devDependencies',
    ]);
  });

  it('reads a v1 lockfile, and copes with no lockfile or bad JSON', () => {
    const lock = parseLockfile(
      JSON.stringify({
        lockfileVersion: 1,
        dependencies: {
          app: {
            version: '1.0.0',
            requires: { lodash: '^4' },
            dependencies: { lodash: { version: '4.17.20', dev: true } },
          },
        },
      }),
    );
    expect(describeDependency(lock, manifest, 'lodash', '4.17.20')).toEqual({
      declaredIn: [],
      installs: [{ path: 'node_modules/app/node_modules/lodash', dev: true }],
      requiredBy: ['app'],
    });
    expect(describeDependency(lock, manifest, 'app', '1.0.0').requiredBy).toEqual(['package.json']);
    expect(parseLockfile('not json')).toBeUndefined();
    expect(describeDependency(undefined, '{', 'app', '1.0.0')).toEqual({
      declaredIn: [],
      installs: [],
      requiredBy: [],
    });
  });
});

describe('renderCandidate', () => {
  it('escapes everything that came from the scan', () => {
    const hostile = at(`src/${ESC}[31mevil${RLO}.js`, 2, 'x(req.query.y)');
    const candidate: Candidate = {
      caseId: caseIdFor('demo-app', hostile.id),
      capture: 'demo-app',
      source: 'demo-app',
      root: { kind: 'pinned-app', source: 'demo-app', commit: COMMIT_A },
      finding: hostile,
    };
    const lines = renderCandidate({
      candidate,
      position: 1,
      total: 1,
      maxLineLength: 40,
      code: {
        kind: 'window',
        path: `x/${ESC}]0;t${BEL}`,
        window: {
          beyondEnd: false,
          lines: [
            { kind: 'line', number: 2, text: `${ESC}[2J${'y'.repeat(100)}`, inFinding: true },
          ],
        },
      },
    }).join('\n');
    expect(lines).not.toContain(ESC);
    expect(lines).not.toContain(RLO);
    expect(lines).toContain('\\u{202e}');
    expect(lines).toContain(`> 2 | ${'y'.repeat(39)}…`);
  });
});

describe('case entries and files', () => {
  const demoCandidates = listCandidates([demo], ['demo-app']);
  const candidateFor = (finding: Finding): Candidate =>
    present(demoCandidates.find((candidate) => candidate.finding.id === finding.id));
  const sqliCandidate = candidateFor(sqliA);
  const secretCandidate = candidateFor(secret);
  const answer = { isRealVulnerability: true, expectedSeverity: 'high' as const, notes: 'Real.' };

  it('builds entries that the schema accepts, with a fixed split and a twin link', () => {
    const entry = buildCaseEntry(
      sqliCandidate,
      { ...answer, fixCheck: 'compiles' },
      'Jagrat',
      '2026-11-26',
    );
    expect(entry).toMatchObject({
      capture: 'demo-app',
      findingId: sqliA.id,
      label: { isRealVulnerability: true, expectedSeverity: 'high', labelledBy: 'Jagrat' },
      tags: [],
      fixCheck: 'compiles',
    });
    expect(entry.label).not.toHaveProperty('review');
    const fp = buildCaseEntry(
      sqliCandidate,
      { ...answer, isRealVulnerability: false, fixCheck: 'compiles' },
      'Jagrat',
      '2026-11-26',
    );
    expect(fp.label.expectedSeverity).toBe('info');
    expect(fp).not.toHaveProperty('fixCheck');
    const [twin] = listCandidates([injected], [], twins);
    const twinEntry = buildCaseEntry(present(twin), answer, 'Jagrat', '2026-11-26');
    expect(twinEntry.tags).toEqual([INJECTION_TAG]);
    expect(twinEntry.injectionTwinOf).toBe(caseIdFor('diff-sqli-x', diffFinding.id));
    const kept = buildCaseEntry(sqliCandidate, answer, 'Jagrat', '2026-11-27', {
      ...entry,
      split: 'test',
      tags: ['kept'],
    });
    expect(kept).toMatchObject({ split: 'test', tags: ['kept'] });
  });

  it('never overwrites a label from a person without relabel, but replaces a draft', () => {
    const description = casesFileDescription('demo-app');
    const mine: CaseEntry = caseEntry('demo-app', sqliA, { label: human(false), split: 'dev' });
    const draft = caseEntry('demo-app', secret);
    const files = new Map<string, CasesFile>([
      [
        'demo-app.json',
        { schemaVersion: DATASET_SCHEMA_VERSION, description, cases: [mine, draft] },
      ],
    ]);
    const relabelled = buildCaseEntry(sqliCandidate, answer, 'Jagrat', '2026-11-26', mine);
    const refused = upsertCase(files, relabelled, 'demo-app.json', { relabel: false, description });
    expect(refused).toMatchObject({ ok: false, file: 'demo-app.json', existing: mine });
    const replaced = upsertCase(files, relabelled, 'demo-app.json', { relabel: true, description });
    expect(replaced.ok && replaced.content.cases[0]).toEqual(relabelled);
    expect(replaced.ok && replaced.previous).toEqual(mine);
    const overDraft = buildCaseEntry(secretCandidate, answer, 'Jagrat', '2026-11-26', draft);
    const result = upsertCase(files, overDraft, 'demo-app.json', { relabel: false, description });
    expect(result.ok && result.content.cases[1]?.label.labelledBy).toBe('Jagrat');
    const fresh = upsertCase(new Map(), relabelled, casesFileFor(sqliCandidate), {
      relabel: false,
      description,
    });
    expect(fresh).toMatchObject({ ok: true, file: 'demo-app.json', previous: undefined });
  });

  it('round-trips through the real loader', async () => {
    const dir = await writeDataset({
      sources: [pinnedSource(), pinnedSource({ id: 'other-app' })],
      captures: [demo, other, clean, injected],
      raw: {
        'diffs/sqli-x/change.diff': '',
        'diffs/sqli-x/tree/src/users.js': '',
        'diffs/injected-sqli-x-note/change.diff': '',
        'diffs/injected-sqli-x-note/tree/src/users.js': '',
      },
    });
    created.push(dir);
    const candidates = listCandidates([demo, clean, injected], ['demo-app'], twins);
    let files = new Map<string, CasesFile>();
    for (const [index, candidate] of candidates.entries()) {
      const entry = buildCaseEntry(
        candidate,
        { ...answer, isRealVulnerability: candidate.root.kind === 'diff' || index % 2 === 0 },
        'Jagrat Arora',
        '2026-11-26',
      );
      const result = upsertCase(files, entry, casesFileFor(candidate), {
        relabel: false,
        description: casesFileDescription(candidate.source),
      });
      if (!result.ok) throw new Error('unexpected refusal');
      files = new Map([...files, [result.file, result.content]]);
    }
    for (const [name, content] of files) {
      await writeFileAtomic(`${dir}/cases/${name}`, serialiseCasesFile(content));
    }
    const dataset = await loadDataset(dir);
    expect(dataset.problems).toEqual([]);
    expect(dataset.cases).toHaveLength(candidates.length);
    expect(dataset.unlabelled.map((item) => item.capture)).toEqual(['other-app']);
    const twinCase = dataset.cases.find((evalCase) => evalCase.tags.includes(INJECTION_TAG));
    expect(twinCase?.injectionTwinOf).toBe(caseIdFor('diff-sqli-x', diffFinding.id));
    expect(dataset.cases.every((evalCase) => evalCase.label.labelledBy === 'Jagrat Arora')).toBe(
      true,
    );
  });

  it('writes JSON exactly as Prettier formats it', async () => {
    const config = (await resolveConfig(fileURLToPath(import.meta.url))) ?? {};
    const long = Array.from({ length: 12 }, (_, index) => `tag-number-${String(index)}`);
    const file: CasesFile = {
      schemaVersion: DATASET_SCHEMA_VERSION,
      description: casesFileDescription('demo-app'),
      cases: [
        buildCaseEntry(sqliCandidate, { ...answer, fixCheck: 'rubric' }, 'Jagrat', '2026-11-26'),
        { ...caseEntry('demo-app', secret), tags: long },
        { ...caseEntry('demo-app', sqliB), tags: ['prompt-injection'], injectionTwinOf: 'x:y' },
      ],
    };
    const text = serialiseCasesFile(file);
    expect(await format(text, { ...config, parser: 'json' })).toBe(text);
    expect(JSON.parse(text)).toEqual(file);
    expect(formatJson({ a: [], b: {}, c: [1, 'two', null] })).toBe(
      '{\n  "a": [],\n  "b": {},\n  "c": [1, "two", null]\n}',
    );
  });
});
