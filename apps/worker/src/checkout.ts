import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { minimalEnv } from '@codewarden/core';
import type { ReviewRequest } from '@codewarden/github-app';
import { WORKSPACE_LAYOUT } from './review-contract.js';

/**
 * Checkout activity (task 4.5): the PR's head and base commits, shallow, into a fresh workspace.
 *
 * - The installation token travels only in the environment, as an `http.extraHeader` scoped to
 *   `https://github.com/`: never in argv, the remote URL or `.git/config`.
 * - The host's system and global git config are ignored, so no LFS filter, credential helper or
 *   hook configured there runs. The repository is created from an empty template (no sample
 *   hooks) and `core.hooksPath` points at an empty directory.
 * - Depth-1 fetch of exactly the two commits, no tags, no submodules; only the remote URL's
 *   protocol is allowed. Symlinks are written as plain files, so a scanner can't follow one out
 *   of the workspace.
 * - Size limits are checked on the tree listing before any file is written.
 * - `.semgrepignore` and `.gitleaksignore` are deleted, so a PR can't hide findings (D26, D27).
 */

export interface CheckoutLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
  /** Per git command. */
  readonly timeoutMs: number;
}

export interface GitResult {
  readonly stdout: string;
}

/** Runs git with an argument array, a working directory and the given environment. */
export type GitRunner = (
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  },
) => Promise<GitResult>;

export interface CheckoutDeps {
  /** Every workspace is created under this directory, and cleanup only deletes inside it. */
  readonly workspaceRoot: string;
  /** An installation access token with contents read on the repository. */
  readonly token: (installationId: number) => Promise<string>;
  readonly limits: CheckoutLimits;
  /** The PR's merge base (GitHub's compare API, D53). Default: the event's base SHA. */
  readonly mergeBase?: (request: ReviewRequest) => Promise<string>;
  /** Default `https://github.com/<owner>/<repo>.git`; tests use a local `file://` repository. */
  readonly remoteUrl?: (request: ReviewRequest) => string;
  readonly git?: GitRunner;
}

/** Larger than the limits allow; retrying can't help. */
export class CheckoutTooLargeError extends Error {
  constructor(what: 'files' | 'bytes') {
    super(`the pull request's tree has too many ${what} to review`);
    this.name = 'CheckoutTooLargeError';
  }
}

/** Cleanup was asked to delete something outside the workspace root. */
export class WorkspaceOutsideRootError extends Error {
  constructor() {
    super('the workspace is outside the workspace root');
    this.name = 'WorkspaceOutsideRootError';
  }
}

/** A git command failed (network, missing commit). Retryable; the message holds no output. */
export class GitCommandError extends Error {
  constructor(command: string, reason: string) {
    super(`git ${command} failed: ${reason}`);
    this.name = 'GitCommandError';
  }
}

/** Large enough for `ls-tree` of a big repository; past it the tree is too large anyway. */
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const SUPPRESSION_FILES = new Set(['.semgrepignore', '.gitleaksignore']);
/** An empty directory (hooks path, init template) and an empty file (global git config). */
const EMPTY_DIR = 'empty';
const NO_CONFIG_FILE = 'gitconfig';

/** The git subcommand in an argument list: the first argument that isn't an option or a `-c` value. */
export function gitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '-c') i += 1;
    else if (!arg.startsWith('-')) return arg;
  }
  return 'command';
}

export const defaultGit: GitRunner = (args, options) =>
  new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error === null) {
          resolvePromise({ stdout });
          return;
        }
        const reason =
          error.killed === true
            ? 'timed out'
            : typeof error.code === 'string'
              ? error.code
              : `exit ${String(error.code)}`;
        reject(new GitCommandError(gitSubcommand(args), reason));
      },
    );
  });

const defaultRemoteUrl = (request: ReviewRequest): string =>
  `https://github.com/${request.repositoryFullName}.git`;

export interface CheckedOut {
  readonly workspace: string;
  /** The commit checked out in `base/`, which the scan diffs against. */
  readonly diffBase: string;
}

interface TreeEntry {
  readonly path: string;
  readonly bytes: number;
}

/** Parses `git ls-tree -r -l -z` output: `<mode> <type> <object> <size>\t<path>\0`. */
export function parseTree(output: string): TreeEntry[] {
  return output
    .split('\0')
    .filter((record) => record !== '')
    .flatMap((record) => {
      const tab = record.indexOf('\t');
      const [, type = '', , size = '-'] = record.slice(0, tab).split(/ +/u);
      // Only blobs become files; gitlinks (submodules) are never fetched.
      if (type !== 'blob') return [];
      return [{ path: record.slice(tab + 1), bytes: size === '-' ? 0 : Number(size) }];
    });
}

function checkLimits(entries: readonly TreeEntry[], limits: CheckoutLimits): void {
  if (entries.length > limits.maxFiles) throw new CheckoutTooLargeError('files');
  const total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  if (total > limits.maxBytes) throw new CheckoutTooLargeError('bytes');
}

/** Git's environment: host config ignored, no prompts or LFS, and the token header if given. */
function gitEnv(workspace: string, token?: string): Record<string, string> {
  const auth: Record<string, string> =
    token === undefined
      ? {}
      : {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
        };
  return minimalEnv(process.env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(workspace, NO_CONFIG_FILE),
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    ...auth,
  });
}

/** `-c` options for every command; `scheme` is the one protocol allowed (none for local work). */
function safetyArgs(workspace: string, scheme?: string): string[] {
  return [
    '-c',
    `core.hooksPath=${join(workspace, EMPTY_DIR)}`,
    '-c',
    'core.symlinks=false',
    '-c',
    'core.longpaths=true',
    '-c',
    'submodule.recurse=false',
    '-c',
    'protocol.allow=never',
    ...(scheme === undefined ? [] : ['-c', `protocol.${scheme}.allow=always`]),
    '-c',
    'advice.detachedHead=false',
  ];
}

/**
 * The unified diff (no context lines) from `base` to `head` in a checked-out workspace, with the
 * same isolation as the checkout and no network. External diff drivers and textconv never run.
 */
export async function diffWorkspace(
  workspace: string,
  base: string,
  head: string,
  options: { readonly git?: GitRunner; readonly timeoutMs: number },
): Promise<string> {
  const git = options.git ?? defaultGit;
  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', base, head];
  const result = await git([...safetyArgs(workspace), ...args], {
    cwd: join(workspace, WORKSPACE_LAYOUT.head),
    env: gitEnv(workspace),
    timeoutMs: options.timeoutMs,
  });
  return result.stdout;
}

async function removeSuppressionFiles(dir: string, entries: readonly TreeEntry[]): Promise<void> {
  for (const entry of entries) {
    const parts = entry.path.split('/');
    if (SUPPRESSION_FILES.has(parts.at(-1) ?? '')) await rm(join(dir, ...parts), { force: true });
  }
}

export async function checkoutPullRequest(
  request: ReviewRequest,
  deps: CheckoutDeps,
): Promise<CheckedOut> {
  const git = deps.git ?? defaultGit;
  const remote = (deps.remoteUrl ?? defaultRemoteUrl)(request);
  const scheme = /^([a-z]+):\/\//u.exec(remote)?.[1];
  if (scheme === undefined) throw new GitCommandError('remote', 'unsupported remote URL');

  await mkdir(deps.workspaceRoot, { recursive: true });
  const workspace = await mkdtemp(
    join(
      deps.workspaceRoot,
      `${WORKSPACE_PREFIX}${String(request.repositoryId)}-${String(request.pullNumber)}-`,
    ),
  );
  try {
    const empty = join(workspace, EMPTY_DIR);
    const gitDir = join(workspace, WORKSPACE_LAYOUT.gitDir);
    const head = join(workspace, WORKSPACE_LAYOUT.head);
    const base = join(workspace, WORKSPACE_LAYOUT.base);
    await mkdir(empty);
    await writeFile(join(workspace, NO_CONFIG_FILE), '');

    const env = gitEnv(workspace, await deps.token(request.installationId));
    const safety = safetyArgs(workspace, scheme);
    const run = (cwd: string, args: readonly string[]) =>
      git([...safety, ...args], { cwd, env, timeoutMs: deps.limits.timeoutMs });

    await run(workspace, [
      'init',
      '--quiet',
      `--template=${empty}`,
      `--separate-git-dir=${gitDir}`,
      head,
    ]);
    await run(head, ['remote', 'add', 'origin', remote]);
    const diffBase = deps.mergeBase === undefined ? request.baseSha : await deps.mergeBase(request);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(diffBase)) {
      throw new GitCommandError('merge-base', 'not a commit ID');
    }
    const commits = [...new Set([request.headSha, diffBase])];
    await run(head, [
      'fetch',
      '--quiet',
      '--depth=1',
      '--no-tags',
      '--no-recurse-submodules',
      'origin',
      ...commits,
    ]);

    const trees = await Promise.all(
      commits.map(async (commit) =>
        parseTree((await run(head, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit])).stdout),
      ),
    );
    for (const entries of trees) checkLimits(entries, deps.limits);

    await run(head, ['checkout', '--quiet', '--detach', request.headSha]);
    await run(head, ['worktree', 'add', '--quiet', '--detach', base, diffBase]);

    // With head === base there is one tree, used for both directories.
    const [headTree = [], baseTree = headTree] = trees;
    await removeSuppressionFiles(head, headTree);
    await removeSuppressionFiles(base, baseTree);
    return { workspace, diffBase };
  } catch (error) {
    await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

/** Every checkout workspace's directory name starts with this. */
export const WORKSPACE_PREFIX = 'review-';

/** A day: far longer than any review's activity timeouts, so an older workspace is abandoned. */
export const STALE_WORKSPACE_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes abandoned workspaces at worker start (D56, D68): a worker killed during the checkout
 * leaves its attempt's workspace behind, and the retry makes a new one. Only real directories
 * directly under the root, named like a workspace and last modified before `maxAgeMs` ago, are
 * removed; links and files are left alone. Returns how many were removed.
 */
export async function sweepStaleWorkspaces(
  workspaceRoot: string,
  options: { readonly now?: number; readonly maxAgeMs?: number } = {},
): Promise<number> {
  const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? STALE_WORKSPACE_AGE_MS);
  const names = await readdir(workspaceRoot).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  });
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(WORKSPACE_PREFIX)) continue;
    const path = join(workspaceRoot, name);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isDirectory() !== true || info.mtimeMs >= cutoff) continue;
    await removeWorkspace(path, workspaceRoot);
    removed += 1;
  }
  return removed;
}

/** Deletes a workspace; refuses anything that isn't strictly inside the workspace root. */
export async function removeWorkspace(workspace: string, workspaceRoot: string): Promise<void> {
  const path = relative(resolve(workspaceRoot), resolve(workspace));
  if (path === '' || path.startsWith('..') || isAbsolute(path) || path.split(sep).includes('..')) {
    throw new WorkspaceOutsideRootError();
  }
  await rm(resolve(workspace), { recursive: true, force: true, maxRetries: 3 });
}
