import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ReviewRequest } from '@codewarden/github-app';
import {
  checkoutPullRequest,
  CheckoutTooLargeError,
  defaultGit,
  GitCommandError,
  gitSubcommand,
  parseTree,
  removeWorkspace,
  STALE_WORKSPACE_AGE_MS,
  sweepStaleWorkspaces,
  WorkspaceOutsideRootError,
  type CheckoutDeps,
  type GitRunner,
} from './checkout.js';

// Assembled at runtime; not a real token.
const TOKEN = ['ghs', 'test', 'not', 'a', 'real', 'token'].join('_');
const LIMITS = { maxFiles: 1000, maxBytes: 10_000_000, timeoutMs: 30_000 };

let remote = '';
let headSha = '';
let baseSha = '';

/** Git for building the fixture repository, isolated from the host's git config. */
function fixtureGit(cwd: string, args: readonly string[], input?: string): string {
  const config = join(tmpdir(), 'codewarden-empty-gitconfig');
  writeFileSync(config, '');
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), 'codewarden-checkout-fixture-'));
  const src = join(root, 'src');
  fixtureGit(root, ['init', '-q', src]);
  mkdirSync(join(src, 'nested'));
  writeFileSync(join(src, 'app.js'), 'console.log(1);\n');
  writeFileSync(join(src, '.semgrepignore'), '*\n');
  writeFileSync(join(src, 'nested', '.gitleaksignore'), 'abc\n');
  fixtureGit(src, ['add', '-A']);
  fixtureGit(src, ['commit', '-q', '-m', 'base']);
  baseSha = fixtureGit(src, ['rev-parse', 'HEAD']);

  writeFileSync(join(src, 'new.js'), 'console.log(2);\n');
  fixtureGit(src, ['add', '-A']);
  // A symlink pointing out of the repository, and a submodule, without touching the file system.
  const target = fixtureGit(src, ['hash-object', '-w', '--stdin'], '../../outside-the-repo');
  fixtureGit(src, ['update-index', '--add', '--cacheinfo', `120000,${target},link`]);
  fixtureGit(src, ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor/sub`]);
  fixtureGit(src, ['commit', '-q', '-m', 'head']);
  headSha = fixtureGit(src, ['rev-parse', 'HEAD']);

  const bare = join(root, 'remote.git');
  fixtureGit(root, ['clone', '-q', '--bare', src, bare]);
  fixtureGit(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  remote = pathToFileURL(bare).href;
}, 60_000);

function request(overrides: Partial<ReviewRequest> = {}): ReviewRequest {
  return {
    deliveryId: 'delivery-1',
    installationId: 99,
    repositoryId: 42,
    repositoryFullName: 'octo-org/demo-repo',
    repositoryPrivate: true,
    pullNumber: 7,
    action: 'opened',
    headSha,
    baseSha,
    fromFork: false,
    ...overrides,
  };
}

function deps(overrides: Partial<CheckoutDeps> = {}): CheckoutDeps {
  return {
    workspaceRoot: mkdtempSync(join(tmpdir(), 'codewarden-workspaces-')),
    token: () => Promise.resolve(TOKEN),
    limits: LIMITS,
    remoteUrl: () => remote,
    ...overrides,
  };
}

describe('checkoutPullRequest', { timeout: 60_000 }, () => {
  it('checks out head and base, without suppression files, symlinks or submodules', async () => {
    const { workspace } = await checkoutPullRequest(request(), deps());
    const head = join(workspace, 'head');
    const base = join(workspace, 'base');
    expect(readFileSync(join(head, 'new.js'), 'utf8')).toBe('console.log(2);\n');
    expect(existsSync(join(base, 'new.js'))).toBe(false);
    expect(existsSync(join(base, 'app.js'))).toBe(true);
    for (const dir of [head, base]) {
      expect(existsSync(join(dir, '.semgrepignore'))).toBe(false);
      expect(existsSync(join(dir, 'nested', '.gitleaksignore'))).toBe(false);
    }
    // The symlink is a plain file holding its target; the submodule was never fetched.
    expect(lstatSync(join(head, 'link')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(head, 'link'), 'utf8')).toBe('../../outside-the-repo');
    const sub = join(head, 'vendor', 'sub');
    expect(existsSync(sub) ? readdirSync(sub) : []).toEqual([]);
    // No hooks were installed, and the checkouts hold only a `.git` pointer file.
    const hooks = join(workspace, 'git', 'hooks');
    expect(existsSync(hooks) ? readdirSync(hooks) : []).toEqual([]);
    expect(lstatSync(join(head, '.git')).isFile()).toBe(true);
  });

  it('checks out the merge base as base/ and returns it as the diff base', async () => {
    const forked = request({ baseSha: headSha });
    const { workspace, diffBase } = await checkoutPullRequest(
      forked,
      deps({ mergeBase: () => Promise.resolve(baseSha) }),
    );
    expect(diffBase).toBe(baseSha);
    expect(existsSync(join(workspace, 'base', 'new.js'))).toBe(false);
    expect(existsSync(join(workspace, 'head', 'new.js'))).toBe(true);
  });

  it('sends the token only in the environment, scoped to github.com', async () => {
    const calls: { args: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
    const recording: GitRunner = (args, options) => {
      calls.push({ args, env: options.env });
      return defaultGit(args, options);
    };
    await checkoutPullRequest(request(), deps({ git: recording }));
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
    for (const call of calls) {
      expect(JSON.stringify(call.args)).not.toContain(TOKEN);
      expect(JSON.stringify(call.args)).not.toContain(basic);
      expect(call.env).toMatchObject({
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      });
      expect(call.args).toEqual(
        expect.arrayContaining(['protocol.allow=never', 'core.symlinks=false']),
      );
    }
    expect(calls.map((call) => gitSubcommand(call.args))).toEqual([
      'init',
      'remote',
      'fetch',
      'ls-tree',
      'ls-tree',
      'checkout',
      'worktree',
    ]);
  });

  it('refuses trees over the file or byte limit before writing them, and leaves nothing behind', async () => {
    const tooManyFiles = deps({ limits: { ...LIMITS, maxFiles: 2 } });
    await expect(checkoutPullRequest(request(), tooManyFiles)).rejects.toBeInstanceOf(
      CheckoutTooLargeError,
    );
    expect(readdirSync(tooManyFiles.workspaceRoot)).toEqual([]);
    const tooManyBytes = deps({ limits: { ...LIMITS, maxBytes: 10 } });
    await expect(checkoutPullRequest(request(), tooManyBytes)).rejects.toThrow('too many bytes');
  });

  it('fails with a retryable git error for a missing commit, and leaves nothing behind', async () => {
    const missing = deps();
    const error = await checkoutPullRequest(request({ headSha: 'f'.repeat(40) }), missing).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(GitCommandError);
    expect(String(error)).toContain('git fetch failed');
    expect(readdirSync(missing.workspaceRoot)).toEqual([]);
  });
});

describe('parseTree', () => {
  it('keeps blobs with their sizes and skips submodules', () => {
    const output = [
      `100644 blob ${'a'.repeat(40)}      12\tapp.js`,
      `160000 commit ${'b'.repeat(40)}       -\tvendor/sub`,
      `120000 blob ${'c'.repeat(40)}       9\tdir with space/link`,
      '',
    ].join('\0');
    expect(parseTree(output)).toEqual([
      { path: 'app.js', bytes: 12 },
      { path: 'dir with space/link', bytes: 9 },
    ]);
  });
});

describe('removeWorkspace', () => {
  it('deletes a workspace inside the root and refuses anything else', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codewarden-workspaces-'));
    const inside = join(root, 'review-1');
    mkdirSync(join(inside, 'head'), { recursive: true });
    await removeWorkspace(inside, root);
    expect(existsSync(inside)).toBe(false);
    await expect(removeWorkspace(root, root)).rejects.toBeInstanceOf(WorkspaceOutsideRootError);
    await expect(removeWorkspace(join(root, '..'), root)).rejects.toBeInstanceOf(
      WorkspaceOutsideRootError,
    );
    await expect(removeWorkspace(tmpdir(), root)).rejects.toBeInstanceOf(WorkspaceOutsideRootError);
  });
});

describe('sweepStaleWorkspaces', () => {
  it('removes only workspace directories older than a day, never links, files or other names', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codewarden-sweep-'));
    const outside = mkdtempSync(join(tmpdir(), 'codewarden-sweep-outside-'));
    const old = new Date(Date.now() - STALE_WORKSPACE_AGE_MS - 60_000);
    const make = (name: string): string => {
      const path = join(root, name);
      mkdirSync(join(path, 'head'), { recursive: true });
      return path;
    };
    const stale = make('review-1-2-abc');
    utimesSync(stale, old, old);
    const fresh = make('review-1-3-def');
    const other = make('keep-me');
    utimesSync(other, old, old);
    const file = join(root, 'review-file');
    writeFileSync(file, 'x');
    utimesSync(file, old, old);
    const link = join(root, 'review-link');
    let linked = true;
    try {
      symlinkSync(outside, link, 'junction');
    } catch {
      linked = false;
    }

    expect(await sweepStaleWorkspaces(root)).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    if (linked) expect(existsSync(link)).toBe(true);
  });

  it('treats a missing root as nothing to sweep', async () => {
    expect(await sweepStaleWorkspaces(join(tmpdir(), 'codewarden-no-such-root-x9'))).toBe(0);
  });
});
