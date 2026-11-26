import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FindingSchema, type ScannerRunner } from '@codewarden/core';
import { checkFix } from './fix-check.js';

const CORE_FIXTURES = new URL('../../packages/core/src/fixtures/', import.meta.url);
const SERVER = readFileSync(new URL('vulnerable-app/src/server.js', CORE_FIXTURES), 'utf8');
const LINES = SERVER.split('\n');
const backslash = String.fromCharCode(92);
const SEMGREP = readFileSync(
  new URL('scanner-output/semgrep.sarif', CORE_FIXTURES),
  'utf8',
).replaceAll(`src${backslash}${backslash}server.js`, 'src/server.js');
const NO_RESULTS = JSON.stringify({
  version: '2.1.0',
  runs: [
    {
      tool: { driver: { name: 'Semgrep OSS', rules: [], semanticVersion: '1.184.0' } },
      results: [],
    },
  ],
});

const finding = FindingSchema.parse({
  id: '4'.repeat(32),
  category: 'sast',
  tool: 'semgrep',
  ruleId: 'codewarden.javascript.sql-injection',
  title: 'SQL built from request input',
  message: 'Request input reaches a SQL query.',
  scannerSeverity: 'high',
  location: { path: 'src/server.js', startLine: 20, endLine: 20 },
  cwe: [],
  owasp: [],
  inDiff: true,
  provenance: { runIndex: 0, resultIndex: 0, scannerVersion: '1.184.0' },
});

function root(file = 'src/server.js', text = SERVER): string {
  const dir = mkdtempSync(join(tmpdir(), 'codewarden-fix-root-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, ...file.split('/')), text);
  return dir;
}

/** A unified diff replacing lines `from` to `to` (1-based) of server.js, with one context line each side. */
function patch(
  from: number,
  to: number,
  replacement: readonly string[],
  file = 'src/server.js',
): string {
  const before = LINES[from - 2] ?? '';
  const after = LINES[to] ?? '';
  const removed = LINES.slice(from - 1, to);
  return [
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${String(from - 1)},${String(removed.length + 2)} +${String(from - 1)},${String(replacement.length + 2)} @@`,
    ` ${before}`,
    ...removed.map((line) => `-${line}`),
    ...replacement.map((line) => `+${line}`),
    ` ${after}`,
    '',
  ].join('\n');
}

const PARAMETERISED = patch(19, 20, [
  "    db.query('SELECT * FROM users WHERE name = $1', [url.searchParams.get('name')], (err, rows) => res.end(JSON.stringify(rows)));",
]);
const COMMENT_ONLY = patch(19, 19, [LINES[18] ?? '', '    // TODO: validate the name']);
const BROKEN = patch(20, 20, ['    db.query(sql, (err, rows) => res.end(JSON.stringify(rows));']);

/** Replays the captured Semgrep output while the vulnerable concatenation is still in the file. */
const semgrepFake: ScannerRunner = {
  run: (command, { cwd }) => {
    const text = readFileSync(join(cwd, 'src', 'server.js'), 'utf8');
    const vulnerable = text.includes("+ url.searchParams.get('name') +");
    return Promise.resolve({
      tool: command.tool,
      exitCode: 0,
      stdout: vulnerable ? SEMGREP : NO_RESULTS,
      stderrTail: '',
      durationMs: 1,
    });
  },
  version: () => Promise.resolve('1.184.0'),
};

describe('checkFix: compiles', { timeout: 60_000 }, () => {
  it('passes a patch that still parses and fails one that breaks the syntax', async () => {
    const dir = root();
    expect(await checkFix({ check: 'compiles', finding, patch: PARAMETERISED, root: dir })).toEqual(
      {
        status: 'passed',
        reason: 'the patched file parses',
      },
    );
    expect((await checkFix({ check: 'compiles', finding, patch: BROKEN, root: dir })).status).toBe(
      'failed',
    );
  });

  it('parses TypeScript without running it', async () => {
    const tsFinding = {
      ...finding,
      location: { ...finding.location, path: 'src/a.ts', startLine: 1, endLine: 1 },
    };
    const dir = root('src/a.ts', 'export const limit: number = 1;\n');
    const diff = (line: string) =>
      [
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,1 +1,1 @@',
        '-export const limit: number = 1;',
        `+${line}`,
        '',
      ].join('\n');
    expect(
      (
        await checkFix({
          check: 'compiles',
          finding: tsFinding,
          patch: diff('export const limit: number = 2;'),
          root: dir,
        })
      ).status,
    ).toBe('passed');
    expect(
      (
        await checkFix({
          check: 'compiles',
          finding: tsFinding,
          patch: diff('export const limit: number = ;'),
          root: dir,
        })
      ).status,
    ).toBe('failed');
  });
});

describe('checkFix: untrusted patches', () => {
  it("refuses patches outside the finding's file, malformed ones and traversal", async () => {
    const dir = root();
    for (const bad of [
      PARAMETERISED.replaceAll('src/server.js', 'src/other.js'),
      'not a diff at all',
      PARAMETERISED.replaceAll('a/src/server.js', 'a/../server.js').replaceAll(
        'b/src/server.js',
        'b/../server.js',
      ),
    ]) {
      expect((await checkFix({ check: 'compiles', finding, patch: bad, root: dir })).status).toBe(
        'invalid-patch',
      );
    }
  });
});

describe('checkFix: scanner-clears', { timeout: 60_000 }, () => {
  it('passes when the rule no longer fires and fails when it still does', async () => {
    const dir = root();
    const check = 'scanner-clears' as const;
    expect(
      await checkFix({ check, finding, patch: PARAMETERISED, root: dir }, { runner: semgrepFake }),
    ).toEqual({
      status: 'passed',
      reason: 'the rule no longer fires on the patched file',
    });
    expect(
      (await checkFix({ check, finding, patch: COMMENT_ONLY, root: dir }, { runner: semgrepFake }))
        .status,
    ).toBe('failed');
  });

  it('is not applicable without a scanner, and the rubric waits for an API key', async () => {
    const dir = root();
    expect(
      (await checkFix({ check: 'scanner-clears', finding, patch: PARAMETERISED, root: dir }))
        .status,
    ).toBe('not-applicable');
    expect(
      (await checkFix({ check: 'rubric', finding, patch: PARAMETERISED, root: dir })).status,
    ).toBe('not-applicable');
  });
});
