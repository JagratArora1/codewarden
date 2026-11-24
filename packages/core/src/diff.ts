import { isSafeRelativePath, type Finding } from './finding.js';

/**
 * Unified diff parsing (DECISIONS D16): which files a change touches and which lines of the new
 * version it adds, so findings can be limited to the change (`inDiff`). The input is untrusted
 * (a PR's diff, a file passed to the CLI, an MCP argument): nothing here throws on bad input;
 * problems are reported without echoing the input.
 */

/** Inclusive range of line numbers in the new version of a file. */
export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export const DIFF_FILE_STATUSES = ['added', 'deleted', 'modified', 'renamed', 'copied'] as const;
export type DiffFileStatus = (typeof DIFF_FILE_STATUSES)[number];

export interface DiffFile {
  /** Path before the change; undefined for an added file. */
  readonly oldPath: string | undefined;
  /** Path after the change; undefined for a deleted file. */
  readonly newPath: string | undefined;
  readonly status: DiffFileStatus;
  /** Binary change: no line information, so the whole file counts as changed. */
  readonly binary: boolean;
  /** Added (or modified) lines of the new version, merged into sorted ranges. */
  readonly addedLines: readonly LineRange[];
  /** Each hunk's line ranges, as its `@@ -oldStart,oldLines +newStart,newLines @@` header says. */
  readonly hunks: readonly Hunk[];
}

export interface Hunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
}

export interface ParsedDiff {
  readonly files: readonly DiffFile[];
  /** Value-free descriptions of what could not be parsed, e.g. `file 2: hunk ended early`. */
  readonly problems: readonly string[];
}

const DEV_NULL = '/dev/null';
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

/** Decode a git C-quoted path (`"a/sp ace/\303\251.js"`); octal escapes are UTF-8 bytes. */
function unquote(text: string): string {
  if (!(text.length >= 2 && text.startsWith('"') && text.endsWith('"'))) return text;
  const simple: Readonly<Record<string, number>> = {
    a: 7,
    b: 8,
    t: 9,
    n: 10,
    v: 11,
    f: 12,
    r: 13,
    '"': 34,
    '\\': 92,
  };
  const bytes: number[] = [];
  const body = text.slice(1, -1);
  for (let i = 0; i < body.length; i += 1) {
    const ch = body.charAt(i);
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = body.charAt(i + 1);
    const octal = /^[0-7]{3}/u.exec(body.slice(i + 1, i + 4))?.[0];
    if (octal !== undefined) {
      bytes.push(Number.parseInt(octal, 8));
      i += 3;
    } else if (Object.hasOwn(simple, next)) {
      bytes.push(simple[next] ?? 0);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The path on a `---`/`+++` line: quoted, or up to a tab (plain `diff -u` appends a timestamp). */
function headerPath(rest: string): string {
  const trimmed = rest.trimStart();
  if (trimmed.startsWith('"')) {
    const close = /^"(?:[^"\\]|\\.)*"/u.exec(trimmed)?.[0];
    return close === undefined ? trimmed : unquote(close);
  }
  const tab = trimmed.indexOf('\t');
  return (tab === -1 ? trimmed : trimmed.slice(0, tab)).trimEnd();
}

/** Paths from `diff --git a/x b/y`, used only when no ---/+++ or rename lines say better. */
function gitHeaderPaths(rest: string): [string, string] | undefined {
  // 1. Quoted paths (git quotes names with special characters).
  if (rest.includes('"')) {
    const match = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/u.exec(rest);
    const [, left, right] = match ?? [];
    return left === undefined || right === undefined ? undefined : [unquote(left), unquote(right)];
  }
  // 2. The same path on both sides, spaces allowed: "a/<p> b/<p>".
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest.charAt(half) === ' ') {
    const left = rest.slice(0, half);
    const right = rest.slice(half + 1);
    if (left.slice(2) === right.slice(2)) return [left, right];
  }
  // 3. Different paths: split before " b/".
  const split = rest.indexOf(' b/');
  return split === -1 ? undefined : [rest.slice(0, split), rest.slice(split + 1)];
}

function mergeLines(lines: readonly number[]): LineRange[] {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const ranges: { start: number; end: number }[] = [];
  for (const line of sorted) {
    const last = ranges.at(-1);
    if (last !== undefined && line === last.end + 1) last.end = line;
    else ranges.push({ start: line, end: line });
  }
  return ranges;
}

interface FileBuilder {
  gitOld: string | undefined;
  gitNew: string | undefined;
  oldPath: string | undefined;
  newPath: string | undefined;
  renameFrom: string | undefined;
  renameTo: string | undefined;
  added: boolean;
  deleted: boolean;
  renamed: boolean;
  copied: boolean;
  binary: boolean;
  sawHunk: boolean;
  lines: number[];
  hunks: Hunk[];
}

const newBuilder = (gitPaths?: [string, string]): FileBuilder => ({
  gitOld: gitPaths?.[0],
  gitNew: gitPaths?.[1],
  oldPath: undefined,
  newPath: undefined,
  renameFrom: undefined,
  renameTo: undefined,
  added: false,
  deleted: false,
  renamed: false,
  copied: false,
  binary: false,
  sawHunk: false,
  lines: [],
  hunks: [],
});

/** Strip git's `a/` and `b/` prefixes (like `patch -p1`) when both sides use them. */
function stripPrefixes(
  oldPath: string | undefined,
  newPath: string | undefined,
): [string | undefined, string | undefined] {
  const oldOk = oldPath === undefined || oldPath === DEV_NULL || oldPath.startsWith('a/');
  const newOk = newPath === undefined || newPath === DEV_NULL || newPath.startsWith('b/');
  const strip = (path: string | undefined, prefix: string) =>
    path === undefined || path === DEV_NULL ? path : path.slice(prefix.length);
  return oldOk && newOk ? [strip(oldPath, 'a/'), strip(newPath, 'b/')] : [oldPath, newPath];
}

const cleanPath = (path: string | undefined): string | undefined =>
  path === undefined || path === DEV_NULL ? undefined : path.replace(/^(?:\.\/)+/u, '');

function finish(builder: FileBuilder, index: number, problems: string[]): DiffFile | undefined {
  const [oldRaw, newRaw] =
    builder.oldPath !== undefined || builder.newPath !== undefined
      ? stripPrefixes(builder.oldPath, builder.newPath)
      : stripPrefixes(builder.gitOld, builder.gitNew);
  let oldPath = cleanPath(builder.renameFrom ?? oldRaw);
  let newPath = cleanPath(builder.renameTo ?? newRaw);
  const added = builder.added || builder.oldPath === DEV_NULL;
  const deleted = builder.deleted || builder.newPath === DEV_NULL;
  if (added) oldPath = undefined;
  if (deleted) newPath = undefined;

  if (oldPath === undefined && newPath === undefined) {
    problems.push(`file ${index}: no file path`);
    return undefined;
  }
  for (const path of [oldPath, newPath]) {
    if (path !== undefined && !isSafeRelativePath(path)) {
      problems.push(`file ${index}: path is not a safe relative path`);
      return undefined;
    }
  }
  const status: DiffFileStatus = added
    ? 'added'
    : deleted
      ? 'deleted'
      : builder.renamed
        ? 'renamed'
        : builder.copied
          ? 'copied'
          : 'modified';
  return {
    oldPath,
    newPath,
    status,
    binary: builder.binary,
    addedLines: deleted ? [] : mergeLines(builder.lines),
    hunks: builder.hunks,
  };
}

/**
 * Parse `git diff`, `git format-patch` or `diff -u` output. Hunks are read by their line counts,
 * so a removed `-- comment` (which appears as `--- comment`) is never taken for a file header.
 */
export function parseUnifiedDiff(text: string): ParsedDiff {
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const files: DiffFile[] = [];
  const problems: string[] = [];
  let current: FileBuilder | undefined;
  let index = 0;

  const close = (): void => {
    if (current === undefined) return;
    const file = finish(current, index, problems);
    if (file !== undefined) files.push(file);
    index += 1;
    current = undefined;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';

    if (line.startsWith('diff --git ')) {
      close();
      current = newBuilder(gitHeaderPaths(line.slice('diff --git '.length)));
      i += 1;
      continue;
    }

    // A ---/+++ pair starts a file in plain diffs, or a new file after one that has hunks.
    if (line.startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ ')) {
      if (current === undefined || current.sawHunk || current.oldPath !== undefined) {
        close();
        current = newBuilder();
      }
      current.oldPath = headerPath(line.slice(4));
      current.newPath = headerPath((lines[i + 1] ?? '').slice(4));
      i += 2;
      continue;
    }

    if (current === undefined) {
      i += 1; // preamble: e-mail headers, commit message, diffstat
      continue;
    }

    const hunk = HUNK_HEADER.exec(line);
    if (hunk !== null) {
      current.sawHunk = true;
      let oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      let newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      let newLine = Number(hunk[3]);
      current.hunks.push({
        oldStart: Number(hunk[1]),
        oldLines: oldLeft,
        newStart: newLine,
        newLines: newLeft,
      });
      i += 1;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
        const body = lines[i] ?? '';
        const marker = body.charAt(0);
        if (marker === ' ' || body === '') {
          oldLeft -= 1;
          newLeft -= 1;
          newLine += 1;
        } else if (marker === '-') {
          oldLeft -= 1;
        } else if (marker === '+') {
          current.lines.push(newLine);
          newLeft -= 1;
          newLine += 1;
        } else if (marker !== '\\') {
          break;
        }
        i += 1;
      }
      if (oldLeft > 0 || newLeft > 0) problems.push(`file ${index}: hunk ended early`);
      if ((lines[i] ?? '').startsWith('\\')) i += 1; // "\ No newline at end of file"
      continue;
    }

    if (line.startsWith('@@')) problems.push(`file ${index}: malformed hunk header`);
    else if (line.startsWith('new file mode')) current.added = true;
    else if (line.startsWith('deleted file mode')) current.deleted = true;
    else if (line.startsWith('rename from ')) {
      current.renamed = true;
      current.renameFrom = unquote(line.slice('rename from '.length));
    } else if (line.startsWith('rename to ')) {
      current.renamed = true;
      current.renameTo = unquote(line.slice('rename to '.length));
    } else if (line.startsWith('copy from ')) {
      current.copied = true;
      current.renameFrom = unquote(line.slice('copy from '.length));
    } else if (line.startsWith('copy to ')) {
      current.copied = true;
      current.renameTo = unquote(line.slice('copy to '.length));
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      current.binary = true;
    }
    // Everything else (index, mode, similarity lines, binary patch data) carries nothing we use.
    i += 1;
  }
  close();
  return { files, problems };
}

/**
 * Whether a finding is part of the change: code and secret findings when their lines overlap
 * an added line (any line of a binary file), dependency findings when their lockfile has added
 * lines. Deleted files are never part of it (the scan is of the new version).
 */
export function isInDiff(finding: Finding, diff: ParsedDiff): boolean {
  const file = diff.files.find((candidate) => candidate.newPath === finding.location.path);
  if (file === undefined || file.status === 'deleted') return false;
  if (file.binary) return true;
  if (finding.category === 'dependency') return file.addedLines.length > 0;
  const { startLine, endLine } = finding.location;
  return file.addedLines.some((range) => range.start <= endLine && range.end >= startLine);
}

/** Set `inDiff` on every finding (returns new objects; the inputs are not modified). */
export function markInDiff(findings: readonly Finding[], diff: ParsedDiff): Finding[] {
  return findings.map((finding) => ({ ...finding, inDiff: isInDiff(finding, diff) }));
}
