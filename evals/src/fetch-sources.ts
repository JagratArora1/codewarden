import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PinnedSource } from './dataset.js';

/**
 * Fetching the pinned eval sources (task 3.2): each into `.codewarden/eval-sources/<id>`, a
 * depth-1 fetch of exactly the pinned commit. Never installed, built or run. Host git config and
 * hooks are shut out as in the worker's checkout (D51). Comments that start with one of the
 * source's `stripCommentMarkers` (Juice Shop's `vuln-code-snippet` labels) are removed, keeping
 * line numbers, so the triage model never reads a label in the code it judges.
 */

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
/** Text files whose comments may carry markers; everything else is left alone. */
const TEXT_EXTENSIONS = /\.(?:[cm]?[jt]sx?|html?|ya?ml|json|md|py|sh|css|scss)$/u;
const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

export type FetchStatus = 'fetched' | 'up-to-date';

export interface FetchResult {
  readonly id: string;
  readonly status: FetchStatus;
  /** Lines whose marker comment was removed. */
  readonly strippedLines: number;
}

export type GitCommand = (args: readonly string[], cwd: string) => Promise<string>;

function isolatedGit(home: string): GitCommand {
  return async (args, cwd) => {
    const { stdout } = await run(
      'git',
      ['-c', 'core.hooksPath=' + join(home, 'no-hooks'), '-c', 'core.symlinks=false', ...args],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_OUTPUT,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
          GIT_TERMINAL_PROMPT: '0',
          GIT_LFS_SKIP_SMUDGE: '1',
        },
      },
    );
    return stdout.trim();
  };
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/**
 * Removes comments that start with a marker, from the comment opener to the end of the line,
 * keeping any code before it and the line itself (so line numbers don't move).
 */
export function stripMarkerComments(
  text: string,
  markers: readonly string[],
): {
  readonly text: string;
  readonly stripped: number;
} {
  if (markers.length === 0) return { text, stripped: 0 };
  const pattern = new RegExp(
    `[ \\t]*(?://|#|/\\*|<!--)[ \\t]*(?:${markers.map(escapeRegExp).join('|')})\\b.*$`,
    'u',
  );
  let stripped = 0;
  const lines = text.split('\n').map((line) => {
    const carriage = line.endsWith('\r') ? '\r' : '';
    const body = carriage === '' ? line : line.slice(0, -1);
    if (!pattern.test(body)) return line;
    stripped += 1;
    return body.replace(pattern, '') + carriage;
  });
  return { text: lines.join('\n'), stripped };
}

async function stripTree(root: string, markers: readonly string[]): Promise<number> {
  if (markers.length === 0) return 0;
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) await walk(join(dir, entry.name));
      } else if (entry.isFile() && TEXT_EXTENSIONS.test(entry.name)) {
        const path = join(dir, entry.name);
        const before = await readFile(path, 'utf8');
        const { text, stripped } = stripMarkerComments(before, markers);
        if (stripped > 0) {
          await writeFile(path, text, 'utf8');
          total += stripped;
        }
      }
    }
  };
  await walk(root);
  return total;
}

export interface FetchOptions {
  /** `.codewarden/eval-sources` by default; each source gets `<root>/<id>`. */
  readonly root: string;
  readonly git?: GitCommand;
}

/** Fetches one source at its pinned commit, unless the checkout is already there. */
export async function fetchSource(
  source: PinnedSource,
  options: FetchOptions,
): Promise<FetchResult> {
  const home = join(options.root, '.git-home');
  await mkdir(join(home, 'no-hooks'), { recursive: true });
  await writeFile(join(home, 'gitconfig'), '');
  const git = options.git ?? isolatedGit(home);
  const dir = join(options.root, source.id);
  const marker = join(dir, '.codewarden-source');
  const done = await readFile(marker, 'utf8').catch(() => '');
  if (done.trim() === source.commit)
    return { id: source.id, status: 'up-to-date', strippedLines: 0 };

  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await git(['init', '--quiet', `--template=${join(home, 'no-hooks')}`], dir);
  await git(['remote', 'add', 'origin', source.repository], dir);
  await git(['fetch', '--quiet', '--depth=1', '--no-tags', 'origin', source.commit], dir);
  await git(['checkout', '--quiet', '--detach', source.commit], dir);
  const head = await git(['rev-parse', 'HEAD'], dir);
  if (head !== source.commit) throw new Error(`${source.id}: checked out ${head}, not the pin`);
  const strippedLines = await stripTree(dir, source.stripCommentMarkers);
  await writeFile(marker, `${source.commit}\n`);
  return { id: source.id, status: 'fetched', strippedLines };
}
