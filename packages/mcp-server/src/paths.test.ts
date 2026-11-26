import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isInsideRoot,
  NoAllowedRootsError,
  NotADirectoryError,
  PathNotAllowedError,
  resolveAllowedDirectory,
} from './paths.js';

// The realpath half of the allow-list (PLAN task 5.1) against a real directory tree. The lexical
// half (`resolveScanPath`) is covered in tools.test.ts.

let base: string;
let root: string;
let outside: string;
const links = { directory: false, file: false };

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'codewarden-mcp-paths-')));
  root = join(base, 'root');
  outside = join(base, 'outside');
  mkdirSync(join(root, 'app', 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'app', 'README.md'), 'hello\n');
  writeFileSync(join(outside, 'secret.txt'), 'not for scanning\n');
  // Directory links: junctions on Windows (no privilege needed), symlinks elsewhere.
  try {
    symlinkSync(outside, join(root, 'escape'), 'junction');
    symlinkSync(join(root, 'app'), join(root, 'alias'), 'junction');
    symlinkSync(root, join(base, 'root-link'), 'junction');
    links.directory = true;
  } catch {
    links.directory = false;
  }
  // File symlinks need a privilege on Windows; skip those checks where they can't be made.
  try {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'file-link'), 'file');
    links.file = true;
  } catch {
    links.file = false;
  }
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('resolveAllowedDirectory', () => {
  it('returns the real path of a directory inside a root, relative or absolute', async () => {
    await expect(resolveAllowedDirectory('app', [root])).resolves.toBe(join(root, 'app'));
    await expect(resolveAllowedDirectory(join(root, 'app', 'src'), [root])).resolves.toBe(
      join(root, 'app', 'src'),
    );
    await expect(resolveAllowedDirectory('.', [root])).resolves.toBe(root);
  });

  it('refuses traversal before touching the file system', async () => {
    await expect(resolveAllowedDirectory('..', [root])).rejects.toThrow(PathNotAllowedError);
    await expect(resolveAllowedDirectory(join('..', 'outside'), [root])).rejects.toThrow(
      PathNotAllowedError,
    );
    await expect(resolveAllowedDirectory(outside, [root])).rejects.toThrow(PathNotAllowedError);
  });

  it('refuses missing paths and files', async () => {
    await expect(resolveAllowedDirectory('nope', [root])).rejects.toThrow(NotADirectoryError);
    await expect(resolveAllowedDirectory(join('app', 'README.md'), [root])).rejects.toThrow(
      NotADirectoryError,
    );
  });

  it('refuses everything without roots, and skips roots that do not exist', async () => {
    await expect(resolveAllowedDirectory(root, [])).rejects.toThrow(NoAllowedRootsError);
    await expect(
      resolveAllowedDirectory(join(root, 'app'), [join(base, 'gone'), root]),
    ).resolves.toBe(join(root, 'app'));
    await expect(resolveAllowedDirectory('app', [join(base, 'gone')])).rejects.toThrow(
      NotADirectoryError,
    );
  });

  it.runIf(process.platform === 'win32')('compares Windows paths case-insensitively', async () => {
    await expect(resolveAllowedDirectory(join(root, 'APP'), [root.toUpperCase()])).resolves.toBe(
      join(root, 'app'),
    );
  });

  describe('with directory links', () => {
    it('refuses a link inside a root that resolves outside it', async ({ skip }) => {
      if (!links.directory) skip();
      await expect(resolveAllowedDirectory('escape', [root])).rejects.toThrow(PathNotAllowedError);
      await expect(resolveAllowedDirectory(join(root, 'escape'), [root])).rejects.toThrow(
        PathNotAllowedError,
      );
    });

    it('follows a link that stays inside the root, returning the real path', async ({ skip }) => {
      if (!links.directory) skip();
      await expect(resolveAllowedDirectory('alias', [root])).resolves.toBe(join(root, 'app'));
    });

    it('accepts a root that is itself a link, written either way', async ({ skip }) => {
      if (!links.directory) skip();
      const linkedRoot = join(base, 'root-link');
      await expect(resolveAllowedDirectory('app', [linkedRoot])).resolves.toBe(join(root, 'app'));
      await expect(resolveAllowedDirectory(join(root, 'app'), [linkedRoot])).resolves.toBe(
        join(root, 'app'),
      );
    });
  });

  it('refuses a file link pointing outside the root', async ({ skip }) => {
    if (!links.file) skip();
    await expect(resolveAllowedDirectory('file-link', [root])).rejects.toThrow(PathNotAllowedError);
  });
});

describe('isInsideRoot', () => {
  it('accepts the root and its descendants only', () => {
    expect(isInsideRoot('/a/b', '/a/b')).toBe(true);
    expect(isInsideRoot('/a/b', '/a/b/c')).toBe(true);
    expect(isInsideRoot('/a/b', '/a/bc')).toBe(false);
    expect(isInsideRoot('/a/b', '/a')).toBe(false);
  });
});
