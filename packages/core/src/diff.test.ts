import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildFindings,
  isInDiff,
  markInDiff,
  parseUnifiedDiff,
  type Finding,
  type FindingDraft,
  type ParsedDiff,
} from './index.js';

const sample = readFileSync(new URL('./fixtures/diffs/git-sample.diff', import.meta.url), 'utf8');
const diff = (...lines: string[]): string => `${lines.join('\n')}\n`;
const fileFor = (parsed: ParsedDiff, path: string) =>
  parsed.files.find((file) => file.newPath === path || file.oldPath === path);

describe('parseUnifiedDiff on real git output', () => {
  const parsed = parseUnifiedDiff(sample);

  it('parses every file without problems', () => {
    expect(parsed.problems).toEqual([]);
    expect(parsed.files).toHaveLength(11);
  });

  it('records added lines across several hunks', () => {
    expect(fileFor(parsed, 'src/app.js')).toEqual({
      oldPath: 'src/app.js',
      newPath: 'src/app.js',
      status: 'modified',
      binary: false,
      addedLines: [
        { start: 5, end: 5 },
        { start: 26, end: 27 },
      ],
      hunks: [
        { oldStart: 2, oldLines: 7, newStart: 2, newLines: 7 },
        { oldStart: 23, oldLines: 6, newStart: 23, newLines: 8 },
      ],
    });
  });

  it('does not mistake a removed "-- comment" line for a file header', () => {
    expect(fileFor(parsed, 'db/schema.sql')?.addedLines).toEqual([{ start: 3, end: 3 }]);
  });

  it('decodes git-quoted paths with spaces and UTF-8', () => {
    const path = `docs/caf${String.fromCodePoint(0xe9)} menu.md`;
    expect(fileFor(parsed, path)).toMatchObject({
      newPath: path,
      addedLines: [{ start: 2, end: 2 }],
    });
  });

  it('marks binary changes, which have no line information', () => {
    expect(fileFor(parsed, 'docs/logo.png')).toMatchObject({ binary: true, addedLines: [] });
  });

  it('skips "\\ No newline at end of file" markers', () => {
    expect(fileFor(parsed, 'docs/note.txt')?.addedLines).toEqual([{ start: 1, end: 2 }]);
  });

  it('handles pure renames, renames with edits and mode-only changes', () => {
    expect(fileFor(parsed, 'lib/moved.js')).toMatchObject({
      oldPath: 'src/moved.js',
      status: 'renamed',
      addedLines: [],
    });
    expect(fileFor(parsed, 'lib/renamed.js')).toMatchObject({
      oldPath: 'src/renamed.js',
      status: 'renamed',
      addedLines: [{ start: 3, end: 3 }],
    });
    expect(fileFor(parsed, 'run.sh')).toMatchObject({ status: 'modified', addedLines: [] });
  });

  it('reads content lines that end in CRLF', () => {
    expect(fileFor(parsed, 'src/crlf.txt')?.addedLines).toEqual([{ start: 2, end: 3 }]);
  });

  it('handles added and deleted files', () => {
    expect(fileFor(parsed, 'src/new.js')).toMatchObject({
      oldPath: undefined,
      status: 'added',
      addedLines: [{ start: 1, end: 2 }],
    });
    expect(fileFor(parsed, 'src/old.js')).toMatchObject({
      newPath: undefined,
      status: 'deleted',
      addedLines: [],
    });
  });

  it('gives the same result when the whole diff uses CRLF line endings', () => {
    const crlf = sample.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n');
    expect(parseUnifiedDiff(crlf).files).toEqual(
      parseUnifiedDiff(sample.replaceAll('\r\n', '\n')).files,
    );
  });
});

describe('parseUnifiedDiff on other formats', () => {
  it('reads plain `diff -u` output with timestamps and no a/ b/ prefixes', () => {
    const parsed = parseUnifiedDiff(
      diff(
        '--- src/app.js\t2026-11-24 10:00:00.000000000 +0530',
        '+++ src/app.js\t2026-11-24 10:05:00.000000000 +0530',
        '@@ -1,2 +1,3 @@',
        ' one',
        '+two',
        ' three',
        '--- src/other.js\t2026-11-24 10:00:00.000000000 +0530',
        '+++ src/other.js\t2026-11-24 10:05:00.000000000 +0530',
        '@@ -1 +1 @@',
        '-old',
        '+new',
      ),
    );
    expect(parsed.problems).toEqual([]);
    expect(parsed.files.map((f) => [f.newPath, f.addedLines])).toEqual([
      ['src/app.js', [{ start: 2, end: 2 }]],
      ['src/other.js', [{ start: 1, end: 1 }]],
    ]);
  });

  it('ignores a format-patch preamble', () => {
    const parsed = parseUnifiedDiff(
      diff(
        'From 1234567 Mon Sep 17 00:00:00 2001',
        'Subject: [PATCH] Add a query',
        '',
        '---',
        ' src/db.js | 1 +',
        '',
        'diff --git a/src/db.js b/src/db.js',
        '--- a/src/db.js',
        '+++ b/src/db.js',
        '@@ -1,0 +2 @@',
        '+db.query(sql);',
      ),
    );
    expect(parsed.files).toEqual([
      {
        oldPath: 'src/db.js',
        newPath: 'src/db.js',
        status: 'modified',
        binary: false,
        addedLines: [{ start: 2, end: 2 }],
        hunks: [{ oldStart: 1, oldLines: 0, newStart: 2, newLines: 1 }],
      },
    ]);
  });

  it('does not mistake an added "++" line for a file header', () => {
    const parsed = parseUnifiedDiff(
      diff('--- a/x.c', '+++ b/x.c', '@@ -1,1 +1,3 @@', ' int i;', '+++ i;', '+--- j;'),
    );
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0]?.addedLines).toEqual([{ start: 2, end: 3 }]);
  });

  it('treats an empty line inside a hunk as context (some tools strip the space)', () => {
    const parsed = parseUnifiedDiff(
      diff('--- a/x', '+++ b/x', '@@ -1,3 +1,4 @@', ' a', '', '+new', ' c'),
    );
    expect(parsed.files[0]?.addedLines).toEqual([{ start: 3, end: 3 }]);
  });

  it('accepts an empty diff', () => {
    expect(parseUnifiedDiff('')).toEqual({ files: [], problems: [] });
  });
});

describe('parseUnifiedDiff on hostile or broken input', () => {
  it('drops a file whose path climbs out of the repository, without echoing it', () => {
    const parsed = parseUnifiedDiff(
      diff('--- a/../../etc/MARKER-77', '+++ b/../../etc/MARKER-77', '@@ -1 +1 @@', '-a', '+b'),
    );
    expect(parsed.files).toEqual([]);
    expect(parsed.problems).toEqual(['file 0: path is not a safe relative path']);
  });

  it('reports a truncated hunk and keeps the lines it did read', () => {
    const parsed = parseUnifiedDiff(diff('--- a/x', '+++ b/x', '@@ -1,5 +1,6 @@', ' a', '+b'));
    expect(parsed.problems).toEqual(['file 0: hunk ended early']);
    expect(parsed.files[0]?.addedLines).toEqual([{ start: 2, end: 2 }]);
  });

  it('reports a malformed hunk header and still parses later files', () => {
    const parsed = parseUnifiedDiff(
      diff(
        'diff --git a/x b/x',
        '--- a/x',
        '+++ b/x',
        '@@ garbage @@',
        'diff --git a/y b/y',
        '--- a/y',
        '+++ b/y',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ),
    );
    expect(parsed.problems).toEqual(['file 0: malformed hunk header']);
    expect(parsed.files.map((f) => f.newPath)).toEqual(['x', 'y']);
  });
});

describe('inDiff', () => {
  const parsed = parseUnifiedDiff(sample);
  const provenance = { runIndex: 0, resultIndex: 0, scannerVersion: '1.0.0' };
  const base = {
    ruleId: 'rule',
    title: 'Title',
    message: 'Message',
    scannerSeverity: 'high' as const,
    provenance,
  };
  const drafts: FindingDraft[] = [
    {
      ...base,
      tool: 'semgrep',
      category: 'sast',
      snippet: 'a',
      location: { path: 'src/app.js', startLine: 5, endLine: 5 },
    },
    {
      ...base,
      tool: 'semgrep',
      category: 'sast',
      snippet: 'b',
      location: { path: 'src/app.js', startLine: 10, endLine: 12 },
    },
    {
      ...base,
      tool: 'semgrep',
      category: 'sast',
      snippet: 'c',
      location: { path: 'src/app.js', startLine: 20, endLine: 26 },
    },
    {
      ...base,
      tool: 'semgrep',
      category: 'sast',
      snippet: 'd',
      location: { path: 'lib/moved.js', startLine: 1, endLine: 1 },
    },
    {
      ...base,
      tool: 'semgrep',
      category: 'sast',
      snippet: 'e',
      location: { path: 'docs/logo.png', startLine: 1, endLine: 1 },
    },
    {
      ...base,
      tool: 'semgrep',
      category: 'sast',
      snippet: 'f',
      location: { path: 'src/untouched.js', startLine: 1, endLine: 1 },
    },
    {
      ...base,
      tool: 'gitleaks',
      category: 'secret',
      secret: { redactedMatch: '[REDACTED:rule:abcdef]', fingerprint: 'abcdef' },
      location: { path: 'src/new.js', startLine: 2, endLine: 2 },
    },
    {
      ...base,
      tool: 'osv-scanner',
      category: 'dependency',
      dependency: {
        ecosystem: 'npm',
        name: 'x',
        version: '1.0.0',
        fixedVersions: [],
        advisoryIds: [],
      },
      location: { path: 'db/schema.sql', startLine: 1, endLine: 1 },
    },
    {
      ...base,
      tool: 'osv-scanner',
      category: 'dependency',
      dependency: {
        ecosystem: 'npm',
        name: 'y',
        version: '1.0.0',
        fixedVersions: [],
        advisoryIds: [],
      },
      location: { path: 'run.sh', startLine: 1, endLine: 1 },
    },
  ];
  const findings: Finding[] = buildFindings(drafts).findings;

  it.each([
    [0, true, 'its line was changed'],
    [1, false, 'its lines are untouched'],
    [2, true, 'its range overlaps an added line'],
    [3, false, 'its file was only renamed'],
    [4, true, 'its file is binary and changed'],
    [5, false, 'its file is not in the diff'],
    [6, true, 'the secret is on an added line of a new file'],
    [7, true, 'the dependency file gained lines'],
    [8, false, 'the dependency file only changed mode'],
  ])('finding %i → %s (%s)', (index, expected) => {
    const finding = findings[index];
    if (finding === undefined) throw new Error('missing finding');
    expect(isInDiff(finding, parsed)).toBe(expected);
  });

  it('marks findings without changing the originals', () => {
    const marked = markInDiff(findings, parsed);
    expect(marked.map((f) => f.inDiff)).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      true,
      false,
    ]);
    expect(findings.every((f) => !f.inDiff)).toBe(true);
  });
});
