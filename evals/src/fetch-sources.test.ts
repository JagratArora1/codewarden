import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { PinnedSource } from './dataset.js';
import { fetchSource, stripMarkerComments } from './fetch-sources.js';

describe('stripMarkerComments', () => {
  it('removes marker comments to the end of the line and keeps the line count', () => {
    const before = [
      '// vuln-code-snippet start loginAdmin',
      "const q = `SELECT * FROM users WHERE email = '${email}'`; // vuln-code-snippet vuln-line loginAdmin",
      '  /* vuln-code-snippet hide-start */',
      '<!-- vuln-code-snippet end -->',
      '// a normal comment about vuln-code-snippet stays',
      'const vulnCodeSnippet = 1;',
    ].join('\r\n');
    const { text, stripped } = stripMarkerComments(before, ['vuln-code-snippet']);
    expect(stripped).toBe(4);
    expect(text.split('\r\n')).toEqual([
      '',
      "const q = `SELECT * FROM users WHERE email = '${email}'`;",
      '',
      '',
      '// a normal comment about vuln-code-snippet stays',
      'const vulnCodeSnippet = 1;',
    ]);
  });

  it('leaves text alone without markers', () => {
    expect(stripMarkerComments('a // b', [])).toEqual({ text: 'a // b', stripped: 0 });
  });
});

describe('fetchSource', { timeout: 60_000 }, () => {
  it('fetches the pinned commit, strips markers, and skips an up-to-date checkout', async () => {
    const work = mkdtempSync(join(tmpdir(), 'codewarden-eval-source-'));
    const config = join(work, 'empty-gitconfig');
    writeFileSync(config, '');
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' },
      }).trim();
    const src = join(work, 'src');
    mkdirSync(join(src, 'routes'), { recursive: true });
    git(work, 'init', '-q', src);
    writeFileSync(join(src, 'routes', 'login.ts'), 'run(q) // vuln-code-snippet vuln-line login\n');
    git(src, 'add', '-A');
    git(src, 'commit', '-q', '-m', 'app');
    const commit = git(src, 'rev-parse', 'HEAD');
    const bare = join(work, 'remote.git');
    git(work, 'clone', '-q', '--bare', src, bare);
    git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');

    const source: PinnedSource = {
      id: 'demo',
      name: 'Demo',
      repository: pathToFileURL(bare).href,
      commit,
      ref: 'main',
      committedAt: '2026-11-25',
      license: 'MIT',
      reason: 'Test.',
      stripCommentMarkers: ['vuln-code-snippet'],
    };
    const root = join(work, 'eval-sources');
    expect(await fetchSource(source, { root })).toEqual({
      id: 'demo',
      status: 'fetched',
      strippedLines: 1,
    });
    expect(readFileSync(join(root, 'demo', 'routes', 'login.ts'), 'utf8')).toBe('run(q)\n');
    expect(await fetchSource(source, { root })).toMatchObject({ status: 'up-to-date' });
  });
});
