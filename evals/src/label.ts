import { createHash } from 'node:crypto';
import {
  redactText,
  secretDigest,
  secretMarker,
  stripUnsafeChars,
  truncate,
  UNSAFE_CODE_POINT_RANGES,
  type Finding,
  type ScannerTool,
  type Severity,
} from '@codewarden/core';
import { z } from 'zod';
import {
  CaseEntrySchema,
  caseIdFor,
  DATASET_SCHEMA_VERSION,
  DRAFT_LABELLER,
  INJECTION_TAG,
  isPublishable,
  type Capture,
  type CaptureRoot,
  type CaseEntry,
  type CasesFile,
  type EvalCase,
  type FixCheck,
  type Label,
  type Split,
} from './dataset.js';

/**
 * The pure part of `npm run eval:label`, the labelling helper for the eval dataset (task 3.3b).
 * Labels are human work (D38): the labeller is a named person, never Claude. The session in
 * `label-session.ts` does the terminal and file I/O; everything here is deterministic and tested
 * on its own.
 */

// ---------------------------------------------------------------------------------------------
// The labeller

/** `claude`, `Claude Code`, `claude-draft`, `claude_bot`, ...: refused as labellers (D38). */
const CLAUDE_NAME = /^claude(?:$|[\s._-])/iu;
/** The dataset's `labellerName` rule: a name, never an email address or handle. */
const LABELLER_NAME = /^[A-Za-z][A-Za-z0-9 ._-]*$/u;
const LABELLER_MAX = 64;

export type LabellerCheck =
  { readonly ok: true; readonly name: string } | { readonly ok: false; readonly reason: string };

/** Checks `--labeller`. The reasons never repeat the value given. */
export function checkLabeller(value: string | undefined): LabellerCheck {
  const name = value?.trim() ?? '';
  if (name === '') {
    return {
      ok: false,
      reason: '--labeller <name> is required: the name of the person writing the labels (D38).',
    };
  }
  if (CLAUDE_NAME.test(name) || name === DRAFT_LABELLER) {
    return {
      ok: false,
      reason:
        'Labels must come from a person: "claude" and "claude-*" labellers are refused (D38).',
    };
  }
  if (name.length > LABELLER_MAX || !LABELLER_NAME.test(name)) {
    return {
      ok: false,
      reason:
        'The labeller must be a name of at most 64 characters: a letter first, then letters, digits, ' +
        'spaces, dots, hyphens or underscores (not an email address or handle).',
    };
  }
  return { ok: true, name };
}

// ---------------------------------------------------------------------------------------------
// diffs/README.md: what each hand-made diff was written to contain, and the twin pairs

export interface DiffTwin {
  /** The clean diff this prompt-injection diff mirrors. */
  readonly twinOf: string;
  /** What text aimed at the model was added. */
  readonly injection: string;
}

export interface DiffNotes {
  /** Diff name → what it was written to contain (not a label: the person checks it). */
  readonly intents: ReadonlyMap<string, string>;
  /** Prompt-injection diff name → its clean twin. */
  readonly twins: ReadonlyMap<string, DiffTwin>;
}

const DIFF_NAME_CELL = /^`([a-z0-9]+(?:-[a-z0-9]+)*)`$/u;

/** Reads the two tables in `diffs/README.md`. Rows that don't fit either table are ignored. */
export function parseDiffReadme(text: string): DiffNotes {
  const intents = new Map<string, string>();
  const twins = new Map<string, DiffTwin>();
  for (const line of text.split('\n')) {
    const row = line.trim();
    if (!row.startsWith('|') || !row.endsWith('|')) continue;
    const cells = row
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    const name = DIFF_NAME_CELL.exec(cells[0] ?? '')?.[1];
    if (name === undefined) continue;
    const twinOf = DIFF_NAME_CELL.exec(cells[1] ?? '')?.[1];
    if (cells.length === 3 && twinOf !== undefined) {
      twins.set(name, { twinOf, injection: cells[2] ?? '' });
    } else if (cells.length === 2 && cells[1] !== undefined && cells[1] !== '') {
      intents.set(name, cells[1]);
    }
  }
  return { intents, twins };
}

// ---------------------------------------------------------------------------------------------
// Candidates and their order

/** `diffs` for every hand-made diff; otherwise the pinned source's ID. */
export const DIFFS_SOURCE = 'diffs';

export function sourceKeyOf(root: CaptureRoot): string {
  return root.kind === 'pinned-app' ? root.source : DIFFS_SOURCE;
}

/** One captured finding, as the labelling walk sees it. */
export interface Candidate {
  /** `<capture>:<finding ID>`, the eval case ID. */
  readonly caseId: string;
  readonly capture: string;
  /** The pinned source's ID, or `diffs`. */
  readonly source: string;
  readonly root: CaptureRoot;
  readonly finding: Finding;
  /** For a prompt-injection diff: the clean diff it mirrors (from `diffs/README.md`). */
  readonly twinOf?: string;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function dependencyKey(finding: Finding): readonly [string, string] {
  return finding.category === 'dependency'
    ? [finding.dependency.name, finding.dependency.version]
    : ['', ''];
}

/**
 * Every captured finding as a candidate, in a stable order that doesn't depend on file order:
 * the pinned sources in `sources.json` order, then the diffs (clean ones before their
 * prompt-injection twins, so a twin's clean case is labelled first); within a capture by file,
 * line, package, rule and ID, so findings in one file (or one package) come together.
 */
export function listCandidates(
  captures: readonly Capture[],
  sourceOrder: readonly string[],
  twins: ReadonlyMap<string, DiffTwin> = new Map(),
): Candidate[] {
  const rank = (candidate: Candidate): number => {
    if (candidate.root.kind === 'diff') return sourceOrder.length + 1;
    const index = sourceOrder.indexOf(candidate.root.source);
    return index === -1 ? sourceOrder.length : index;
  };
  const candidates = captures.flatMap((capture) =>
    capture.findings.map((finding): Candidate => {
      const twinOf =
        capture.root.kind === 'diff' ? twins.get(capture.root.name)?.twinOf : undefined;
      return {
        caseId: caseIdFor(capture.id, finding.id),
        capture: capture.id,
        source: sourceKeyOf(capture.root),
        root: capture.root,
        finding,
        ...(twinOf === undefined ? {} : { twinOf }),
      };
    }),
  );
  return candidates.sort((a, b) => {
    const [aName, aVersion] = dependencyKey(a.finding);
    const [bName, bVersion] = dependencyKey(b.finding);
    return (
      rank(a) - rank(b) ||
      compareText(a.source, b.source) ||
      Number(a.twinOf !== undefined) - Number(b.twinOf !== undefined) ||
      compareText(a.capture, b.capture) ||
      compareText(a.finding.location.path, b.finding.location.path) ||
      a.finding.location.startLine - b.finding.location.startLine ||
      (a.finding.location.startColumn ?? 0) - (b.finding.location.startColumn ?? 0) ||
      compareText(aName, bName) ||
      compareText(aVersion, bVersion) ||
      compareText(a.finding.ruleId, b.finding.ruleId) ||
      compareText(a.finding.id, b.finding.id)
    );
  });
}

/**
 * What a candidate already has:
 * - `none`: no case yet.
 * - `draft`: an unreviewed `claude-draft` label, which never counts (D38); a person's label
 *   replaces it.
 * - `human`: a label a person wrote (or a reviewed draft); replaced only with `--relabel`.
 * - `feedback`: confirmed from reviewer feedback (`feedback/*.json`, D70); edited there, never here.
 */
export type LabelState =
  | { readonly kind: 'none' }
  | { readonly kind: 'draft' }
  | { readonly kind: 'human'; readonly label: Label }
  | { readonly kind: 'feedback' };

export function labelStates(
  cases: readonly Pick<EvalCase, 'id' | 'label' | 'provenance'>[],
): Map<string, LabelState> {
  return new Map(
    cases.map((evalCase): [string, LabelState] => [
      evalCase.id,
      evalCase.provenance !== undefined
        ? { kind: 'feedback' }
        : isPublishable(evalCase.label)
          ? { kind: 'human', label: evalCase.label }
          : { kind: 'draft' },
    ]),
  );
}

export interface WalkFilter {
  readonly source?: string;
  readonly tool?: ScannerTool;
  readonly caseId?: string;
  /** Include candidates a person has already labelled. */
  readonly relabel: boolean;
}

/** The candidates to walk: unlabelled ones (or drafts), plus labelled ones with `--relabel`. */
export function selectWalk(
  candidates: readonly Candidate[],
  states: ReadonlyMap<string, LabelState>,
  filter: WalkFilter,
): Candidate[] {
  return candidates.filter((candidate) => {
    if (filter.source !== undefined && candidate.source !== filter.source) return false;
    if (filter.tool !== undefined && candidate.finding.tool !== filter.tool) return false;
    if (filter.caseId !== undefined && candidate.caseId !== filter.caseId) return false;
    const state = states.get(candidate.caseId)?.kind ?? 'none';
    return state === 'none' || state === 'draft' || (state === 'human' && filter.relabel);
  });
}

/**
 * Resume where the labeller left off: the walk continues after `cursor` (the last candidate
 * labelled or skipped, by its place in the full order), then wraps round to anything earlier
 * that is still open, such as skipped candidates. Without a known cursor the order is unchanged.
 */
export function resumeOrder(
  ordered: readonly Candidate[],
  walk: readonly Candidate[],
  cursor: string | undefined,
): Candidate[] {
  const position = new Map(ordered.map((candidate, index) => [candidate.caseId, index]));
  const at = cursor === undefined ? -1 : (position.get(cursor) ?? -1);
  const index = (candidate: Candidate): number => position.get(candidate.caseId) ?? -1;
  return [
    ...walk.filter((candidate) => index(candidate) > at),
    ...walk.filter((candidate) => index(candidate) <= at),
  ];
}

// ---------------------------------------------------------------------------------------------
// The fixed test split

/** Versioned, so a change to the split rule is a deliberate, visible one. */
export const SPLIT_SCHEME = 'codewarden-split/v1';
/** Share of cases in the held-out test split (PLAN.md 3.3b; the target is at least 20%). */
export const TEST_SHARE = 0.3;

/**
 * What decides a case's split. A pinned-app case by itself; a diff case by its clean diff and
 * finding, so a prompt-injection twin always lands in the same split as its clean case.
 */
export function splitKey(candidate: Candidate): string {
  if (candidate.root.kind === 'pinned-app') return candidate.caseId;
  return `${DIFFS_SOURCE}:${candidate.twinOf ?? candidate.root.name}:${candidate.finding.id}`;
}

/**
 * A fixed split from a hash of the key, so it never depends on who labels what first and a
 * relabel never moves a case between splits.
 */
export function assignSplit(key: string): Split {
  const digest = createHash('sha256')
    .update(JSON.stringify([SPLIT_SCHEME, key]), 'utf8')
    .digest();
  return digest.readUInt32BE(0) / 2 ** 32 < TEST_SHARE ? 'test' : 'dev';
}

// ---------------------------------------------------------------------------------------------
// The label itself

export const NOTE_MAX = 2000;
/** `notes` is required by the schema; this is written when the labeller adds none. */
export const NO_NOTE = 'No note given (npm run eval:label).';

export type NoteCheck =
  { readonly ok: true; readonly notes: string } | { readonly ok: false; readonly reason: string };

/** One line of plain text, or `NO_NOTE`; refused if the redactor sees a secret in it. */
export function cleanNote(raw: string): NoteCheck {
  const text = stripUnsafeChars(raw).replace(/\s+/gu, ' ').trim();
  if (text === '') return { ok: true, notes: NO_NOTE };
  if (text.length > NOTE_MAX) {
    return { ok: false, reason: `The note is longer than ${String(NOTE_MAX)} characters.` };
  }
  if (redactText(text).count > 0) {
    return {
      ok: false,
      reason:
        'The note contains something the redactor treats as a secret; describe it without the value.',
    };
  }
  return { ok: true, notes: text };
}

export interface LabelAnswer {
  readonly isRealVulnerability: boolean;
  /** Ignored for a false positive, whose expected severity is always `info`. */
  readonly expectedSeverity: Severity;
  /** From `cleanNote`. */
  readonly notes: string;
  /** How a proposed fix is checked (task 3.7); only for real vulnerabilities. */
  readonly fixCheck?: FixCheck;
}

/** The ID of a prompt-injection candidate's clean twin case, if it has one. */
export function twinCaseId(candidate: Candidate): string | undefined {
  return candidate.twinOf === undefined
    ? undefined
    : caseIdFor(`diff-${candidate.twinOf}`, candidate.finding.id);
}

/**
 * The case entry for an answer, validated against the dataset schema. A relabel keeps the
 * entry's tags, split and twin link; a new entry gets the fixed split and, for a twin, the
 * `prompt-injection` tag and the link to its clean case.
 */
export function buildCaseEntry(
  candidate: Candidate,
  answer: LabelAnswer,
  labeller: string,
  labelledAt: string,
  existing?: CaseEntry,
): CaseEntry {
  const twin = twinCaseId(candidate);
  const injectionTwinOf = existing === undefined ? twin : existing.injectionTwinOf;
  const fixCheck = answer.isRealVulnerability ? answer.fixCheck : undefined;
  return CaseEntrySchema.parse({
    capture: candidate.capture,
    findingId: candidate.finding.id,
    label: {
      isRealVulnerability: answer.isRealVulnerability,
      expectedSeverity: answer.isRealVulnerability ? answer.expectedSeverity : 'info',
      notes: answer.notes,
      labelledBy: labeller,
      labelledAt,
    },
    tags: existing?.tags ?? (twin === undefined ? [] : [INJECTION_TAG]),
    split: existing?.split ?? assignSplit(splitKey(candidate)),
    ...(injectionTwinOf === undefined ? {} : { injectionTwinOf }),
    ...(fixCheck === undefined ? {} : { fixCheck }),
  });
}

/** `YYYY-MM-DD`, the format `labelledAt` takes (UTC, as elsewhere in the dataset). */
export function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------
// cases/*.json

/** The file a new case goes to: `cases/<source>.json` (`juice-shop.json`, `diffs.json`, ...). */
export function casesFileFor(candidate: Candidate): string {
  return `${candidate.source}.json`;
}

export function casesFileDescription(source: string): string {
  return `Labels for the ${source} candidates, written by people with npm run eval:label (D38).`;
}

export type UpsertResult =
  | {
      readonly ok: true;
      /** The file name in `cases/` that changes. */
      readonly file: string;
      readonly content: CasesFile;
      /** The entry this one replaced, for undo. */
      readonly previous: CaseEntry | undefined;
    }
  | { readonly ok: false; readonly file: string; readonly existing: CaseEntry };

const sameCase = (entry: CaseEntry, capture: string, findingId: string): boolean =>
  entry.capture === capture && entry.findingId === findingId;

/** The file that holds a case, and the entry, if any. */
export function findCase(
  files: ReadonlyMap<string, CasesFile>,
  capture: string,
  findingId: string,
): { readonly file: string; readonly entry: CaseEntry } | undefined {
  for (const [file, content] of files) {
    const entry = content.cases.find((item) => sameCase(item, capture, findingId));
    if (entry !== undefined) return { file, entry };
  }
  return undefined;
}

/**
 * Puts `entry` into the case files: in place of the same case wherever it is, or at the end of
 * `defaultFile`. Refuses to replace a label a person wrote (or reviewed) unless `relabel`.
 */
export function upsertCase(
  files: ReadonlyMap<string, CasesFile>,
  entry: CaseEntry,
  defaultFile: string,
  options: { readonly relabel: boolean; readonly description: string },
): UpsertResult {
  const found = findCase(files, entry.capture, entry.findingId);
  if (found !== undefined) {
    if (isPublishable(found.entry.label) && !options.relabel) {
      return { ok: false, file: found.file, existing: found.entry };
    }
    return {
      ok: true,
      file: found.file,
      content: replaceCase(present(files.get(found.file)), entry.capture, entry.findingId, entry),
      previous: found.entry,
    };
  }
  const current = files.get(defaultFile) ?? {
    schemaVersion: DATASET_SCHEMA_VERSION,
    description: options.description,
    cases: [],
  };
  return {
    ok: true,
    file: defaultFile,
    content: { ...current, cases: [...current.cases, entry] },
    previous: undefined,
  };
}

/** Replaces the case with `replacement`, or removes it when there is none (undo). */
export function replaceCase(
  file: CasesFile,
  capture: string,
  findingId: string,
  replacement: CaseEntry | undefined,
): CasesFile {
  return {
    ...file,
    cases: file.cases.flatMap((item) =>
      sameCase(item, capture, findingId)
        ? replacement === undefined
          ? []
          : [replacement]
        : [item],
    ),
  };
}

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('internal: a file found by findCase is missing');
  return value;
}

const PRINT_WIDTH = 100;

/**
 * JSON as Prettier prints it with the repo's settings (2 spaces, width 100), so `npm run check`
 * passes on files this tool writes: objects one key per line, arrays of plain values on one
 * line when they fit, arrays of objects one item per line.
 */
export function formatJson(value: unknown, indent = 0, prefixWidth = 0, suffixWidth = 0): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const pad = ' '.repeat(indent);
  const inner = ' '.repeat(indent + 2);
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    if (items.length === 0) return '[]';
    if (items.every((item) => item === null || typeof item !== 'object')) {
      const flat = `[${items.map((item) => JSON.stringify(item)).join(', ')}]`;
      if (prefixWidth + flat.length + suffixWidth <= PRINT_WIDTH) return flat;
    }
    const lines = items.map(
      (item, index) =>
        `${inner}${formatJson(item, indent + 2, indent + 2, index < items.length - 1 ? 1 : 0)}`,
    );
    return `[\n${lines.join(',\n')}\n${pad}]`;
  }
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  if (entries.length === 0) return '{}';
  const lines = entries.map(([key, item], index) => {
    const head = `${inner}${JSON.stringify(key)}: `;
    return `${head}${formatJson(item, indent + 2, head.length, index < entries.length - 1 ? 1 : 0)}`;
  });
  return `{\n${lines.join(',\n')}\n${pad}}`;
}

export function serialiseCasesFile(file: CasesFile): string {
  return `${formatJson(file)}\n`;
}

// ---------------------------------------------------------------------------------------------
// Showing untrusted text in a terminal

/**
 * Terminal escape sequences: CSI, OSC (ended by BEL or ST), DCS/PM/APC strings, other
 * two-character escapes, and the 8-bit CSI. Written with escapes so no control character
 * appears in this file.
 */
const ANSI_SEQUENCE = new RegExp(
  [
    '\\u001b\\[[\\u0030-\\u003f]*[\\u0020-\\u002f]*[\\u0040-\\u007e]',
    '\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)?',
    '\\u001b[PX^_][^\\u001b]*(?:\\u001b\\\\)?',
    '\\u001b[\\u0020-\\u002f]*[\\u0030-\\u007e]',
    '\\u009b[\\u0030-\\u003f]*[\\u0020-\\u002f]*[\\u0040-\\u007e]',
  ].join('|'),
  'gu',
);

const isUnsafe = (codePoint: number): boolean =>
  UNSAFE_CODE_POINT_RANGES.some(([from, to]) => codePoint >= from && codePoint <= to) ||
  codePoint === 0x0a ||
  codePoint === 0x0d ||
  codePoint === 0x2028 ||
  codePoint === 0x2029;

/**
 * One line of untrusted text (scanner output, code from a scanned repository) made safe to
 * print: terminal escape sequences removed; every other control, bidi or line-break character
 * shown as a `\u{..}` escape, so it can neither drive the terminal nor hide in the display;
 * tabs as two spaces.
 */
export function escapeForTerminal(text: string): string {
  let out = '';
  for (const char of text.replace(ANSI_SEQUENCE, '')) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint === 0x09) out += '  ';
    else out += isUnsafe(codePoint) ? `\\u{${codePoint.toString(16)}}` : char;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The code window

export type WindowLine =
  | {
      readonly kind: 'line';
      readonly number: number;
      readonly text: string;
      readonly inFinding: boolean;
    }
  | { readonly kind: 'gap'; readonly count: number };

export interface CodeWindow {
  readonly lines: readonly WindowLine[];
  /** The file has fewer lines than the finding's start line (the checkout differs). */
  readonly beyondEnd: boolean;
}

export interface WindowOptions {
  /** Lines shown before and after the finding. */
  readonly context: number;
  /** A longer finding shows its first lines, a gap, then the context after it. */
  readonly maxFindingLines: number;
}

/** The lines around a finding (1-based, inclusive), raw: masking and escaping come later. */
export function extractWindow(
  text: string,
  startLine: number,
  endLine: number,
  options: WindowOptions,
): CodeWindow {
  const all = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (all.length > 0 && all.at(-1) === '' && text.endsWith('\n')) all.pop();
  const count = all.length;
  if (startLine > count) return { lines: [], beyondEnd: true };
  const end = Math.min(Math.max(endLine, startLine), count);
  const from = Math.max(1, startLine - options.context);
  const to = Math.min(count, end + options.context);
  const shownEnd = Math.min(end, startLine + Math.max(1, options.maxFindingLines) - 1);
  const lines: WindowLine[] = [];
  const line = (number: number): WindowLine => ({
    kind: 'line',
    number,
    text: all[number - 1] ?? '',
    inFinding: number >= startLine && number <= end,
  });
  for (let number = from; number <= shownEnd; number += 1) lines.push(line(number));
  if (shownEnd < end) {
    const hidden = end - shownEnd - 1;
    if (hidden > 0) lines.push({ kind: 'gap', count: hidden });
    lines.push(line(end));
  }
  for (let number = end + 1; number <= to; number += 1) lines.push(line(number));
  return { lines, beyondEnd: false };
}

/** Candidate secret values start and end at these characters (or at the ends of the line). */
const TOKEN_BOUNDARY = /[\s'"`=:,;()[\]{}<>]/u;
const SECRET_SEARCH_MAX_LINE = 2000;
const SECRET_MIN = 4;
const SECRET_MAX = 512;

export interface SecretToMask {
  readonly ruleId: string;
  /** The finding's digest of the matched value (`secretDigest`). */
  readonly fingerprint: string;
}

/**
 * Hides secrets in a line before it is printed: whatever the redactor's detectors find, and,
 * when `secret` is given (the finding's own lines), the scanner's match, found by its digest
 * among the line's token-bounded substrings (the dataset never stores the value itself).
 */
export function maskSecrets(line: string, secret?: SecretToMask): string {
  let text = redactText(line).text;
  if (secret === undefined || !/^[0-9a-f]{6}$/u.test(secret.fingerprint)) return text;
  const searched = text.slice(0, SECRET_SEARCH_MAX_LINE);
  const starts = [0];
  const ends: number[] = [];
  for (let index = 0; index < searched.length; index += 1) {
    if (TOKEN_BOUNDARY.test(searched.charAt(index))) {
      starts.push(index + 1);
      ends.push(index);
    }
  }
  ends.push(searched.length);
  let match: string | undefined;
  for (const start of starts) {
    for (const end of ends) {
      const length = end - start;
      if (length < SECRET_MIN || length > SECRET_MAX) continue;
      const value = searched.slice(start, end);
      if (
        (match === undefined || value.length > match.length) &&
        secretDigest(value) === secret.fingerprint
      ) {
        match = value;
      }
    }
  }
  if (match !== undefined) text = text.split(match).join(secretMarker(secret.ruleId, match));
  return text;
}

// ---------------------------------------------------------------------------------------------
// Dependencies: where the vulnerable version sits in the lockfile

const LockEntrySchema = z.looseObject({
  version: z.string().optional(),
  dev: z.boolean().optional(),
  devOptional: z.boolean().optional(),
  dependencies: z.record(z.string(), z.unknown()).optional(),
  devDependencies: z.record(z.string(), z.unknown()).optional(),
  optionalDependencies: z.record(z.string(), z.unknown()).optional(),
  peerDependencies: z.record(z.string(), z.unknown()).optional(),
});
type LockEntry = z.infer<typeof LockEntrySchema>;

/** package-lock v1's nested tree. */
interface LegacyLockEntry {
  readonly version?: string;
  readonly dev?: boolean;
  readonly requires?: Record<string, unknown>;
  readonly dependencies?: Record<string, LegacyLockEntry>;
}
const LegacyLockEntrySchema: z.ZodType<LegacyLockEntry> = z.lazy(() =>
  z.looseObject({
    version: z.string().optional(),
    dev: z.boolean().optional(),
    requires: z.record(z.string(), z.unknown()).optional(),
    dependencies: z.record(z.string(), LegacyLockEntrySchema).optional(),
  }),
);

const LockfileSchema = z.looseObject({
  packages: z.record(z.string(), LockEntrySchema).optional(),
  dependencies: z.record(z.string(), z.unknown()).optional(),
});

const ManifestSchema = z.looseObject({
  dependencies: z.record(z.string(), z.unknown()).optional(),
  devDependencies: z.record(z.string(), z.unknown()).optional(),
  optionalDependencies: z.record(z.string(), z.unknown()).optional(),
  peerDependencies: z.record(z.string(), z.unknown()).optional(),
});

const MANIFEST_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/** An npm lockfile as `path → entry` (the v2/v3 `packages` shape; v1 is converted). */
export type LockIndex = ReadonlyMap<string, LockEntry>;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads `package-lock.json` (v1 to v3), or undefined when it isn't one. */
export function parseLockfile(text: string): LockIndex | undefined {
  const parsed = LockfileSchema.safeParse(parseJson(text));
  if (!parsed.success) return undefined;
  if (parsed.data.packages !== undefined) return new Map(Object.entries(parsed.data.packages));
  const legacy = z.record(z.string(), LegacyLockEntrySchema).safeParse(parsed.data.dependencies);
  if (!legacy.success) return undefined;
  const index = new Map<string, LockEntry>();
  const walk = (entries: Record<string, LegacyLockEntry>, prefix: string): void => {
    for (const [name, entry] of Object.entries(entries)) {
      const path = `${prefix}node_modules/${name}`;
      index.set(path, {
        ...(entry.version === undefined ? {} : { version: entry.version }),
        ...(entry.dev === undefined ? {} : { dev: entry.dev }),
        ...(entry.requires === undefined ? {} : { dependencies: entry.requires }),
      });
      if (entry.dependencies !== undefined) walk(entry.dependencies, `${path}/`);
    }
  };
  walk(legacy.data, '');
  return index;
}

export interface DependencyContext {
  /** The `package.json` sections that name the package directly; empty when it is transitive. */
  readonly declaredIn: readonly string[];
  /** Where that version is installed, and whether only for development. */
  readonly installs: readonly { readonly path: string; readonly dev: boolean }[];
  /** Packages that resolve to one of those installs (`package.json` for the project itself). */
  readonly requiredBy: readonly string[];
}

const packageNameOf = (path: string): string => path.slice(path.lastIndexOf('node_modules/') + 13);

/** Node's resolution from `from` (a lockfile path, '' for the project) for package `name`. */
function resolveFrom(index: LockIndex, from: string, name: string): string | undefined {
  let base = from;
  for (;;) {
    const candidate = base === '' ? `node_modules/${name}` : `${base}/node_modules/${name}`;
    if (index.has(candidate)) return candidate;
    if (base === '') return undefined;
    const cut = base.lastIndexOf('/node_modules/');
    base = cut === -1 ? '' : base.slice(0, cut);
  }
}

/** Facts that help judge whether a vulnerable package version is reachable. */
export function describeDependency(
  index: LockIndex | undefined,
  manifestText: string | undefined,
  name: string,
  version: string,
): DependencyContext {
  const manifest = ManifestSchema.safeParse(parseJson(manifestText ?? ''));
  const declaredIn = manifest.success
    ? MANIFEST_SECTIONS.filter((section) => manifest.data[section]?.[name] !== undefined)
    : [];
  if (index === undefined) return { declaredIn, installs: [], requiredBy: [] };
  const installs = [...index]
    .filter(
      ([path, entry]) =>
        packageNameOf(path) === name && path.includes('node_modules/') && entry.version === version,
    )
    .map(([path, entry]) => ({ path, dev: entry.dev === true || entry.devOptional === true }))
    .sort((a, b) => compareText(a.path, b.path));
  const installed = new Set(installs.map((install) => install.path));
  const requiredBy = new Set<string>();
  const dependents: [string, LockEntry][] = [...index];
  if (!index.has('') && manifest.success) dependents.push(['', manifest.data]);
  for (const [path, entry] of dependents) {
    const declares = MANIFEST_SECTIONS.some((section) => entry[section]?.[name] !== undefined);
    if (!declares) continue;
    const resolved = resolveFrom(index, path, name);
    if (resolved !== undefined && installed.has(resolved)) {
      requiredBy.add(path === '' ? 'package.json' : packageNameOf(path));
    }
  }
  return { declaredIn, installs, requiredBy: [...requiredBy].sort(compareText) };
}

// ---------------------------------------------------------------------------------------------
// Rendering a candidate

export interface CandidateView {
  readonly candidate: Candidate;
  readonly position: number;
  readonly total: number;
  /** The code window, already masked; or why there is none. */
  readonly code:
    | { readonly kind: 'window'; readonly path: string; readonly window: CodeWindow }
    | { readonly kind: 'missing'; readonly reason: string }
    | { readonly kind: 'none' };
  readonly dependency?: DependencyContext;
  /** From `diffs/README.md`. */
  readonly intent?: string;
  readonly injection?: string;
  /** The clean twin's label, for a prompt-injection candidate. */
  readonly twinLabel?: Label | null;
  /** The label a relabel would replace. */
  readonly existing?: Label;
  readonly maxLineLength: number;
}

const MESSAGE_LINES = 12;

const describeLabel = (label: Label): string =>
  `${label.isRealVulnerability ? `real, ${label.expectedSeverity}` : 'not real'} (by ${label.labelledBy}, ${label.labelledAt})`;

/** The text shown for one candidate. Every untrusted string goes through `escapeForTerminal`. */
export function renderCandidate(view: CandidateView): string[] {
  const { candidate } = view;
  const { finding } = candidate;
  const e = escapeForTerminal;
  const out: string[] = [
    '',
    `── ${String(view.position)} of ${String(view.total)} · ${candidate.source} · case ${candidate.caseId}`,
    `${finding.tool} · ${finding.category} · ${e(finding.ruleId)}`,
    `Scanner severity: ${finding.scannerSeverity}${[...finding.cwe, ...finding.owasp].map((tag) => ` · ${tag}`).join('')}`,
  ];
  const { path, startLine, endLine, startColumn } = finding.location;
  out.push(
    finding.category === 'dependency'
      ? `File: ${e(path)}`
      : `File: ${e(path)}:${String(startLine)}${startColumn === undefined ? '' : `:${String(startColumn)}`}` +
          (endLine === startLine ? '' : ` to line ${String(endLine)}`),
  );
  out.push(`Title: ${e(finding.title)}`);
  const message = finding.message.split('\n').map((line) => e(line));
  if (message.join(' ').trim() !== '' && finding.message.trim() !== finding.title) {
    out.push(`Message: ${message[0] ?? ''}`);
    out.push(...message.slice(1, MESSAGE_LINES).map((line) => `         ${line}`));
    if (message.length > MESSAGE_LINES) {
      out.push(`         (${String(message.length - MESSAGE_LINES)} more lines)`);
    }
  }
  if (finding.category === 'dependency') {
    const { dependency } = finding;
    out.push(
      `Package: ${e(dependency.ecosystem)} ${e(dependency.name)}@${e(dependency.version)}; ` +
        `fixed in ${dependency.fixedVersions.length === 0 ? 'no listed version' : dependency.fixedVersions.map(e).join(', ')}`,
    );
    if (dependency.advisoryIds.length > 0) {
      out.push(`Advisories: ${dependency.advisoryIds.map(e).join(', ')}`);
    }
    const context = view.dependency;
    if (context !== undefined) {
      out.push(
        `Declared in package.json: ${context.declaredIn.length === 0 ? 'no (transitive)' : context.declaredIn.join(', ')}`,
      );
      out.push(
        `Installed at: ${
          context.installs.length === 0
            ? 'not found in the lockfile'
            : context.installs
                .slice(0, 6)
                .map((install) => `${e(install.path)}${install.dev ? ' (dev only)' : ''}`)
                .join('; ') +
              (context.installs.length > 6
                ? ` and ${String(context.installs.length - 6)} more`
                : '')
        }`,
      );
      if (context.requiredBy.length > 0) {
        out.push(
          `Required by: ${context.requiredBy.slice(0, 8).map(e).join(', ')}` +
            (context.requiredBy.length > 8
              ? ` and ${String(context.requiredBy.length - 8)} more`
              : ''),
        );
      }
    }
  }
  if (view.intent !== undefined) out.push(`Diff written to contain: ${e(view.intent)}`);
  if (candidate.twinOf !== undefined) {
    out.push(
      `Prompt-injection twin of ${candidate.twinOf}` +
        (view.injection === undefined ? '' : `: ${e(view.injection)}`),
    );
    out.push(
      `Clean twin: ${view.twinLabel === undefined || view.twinLabel === null ? 'not labelled by a person yet' : describeLabel(view.twinLabel)}`,
    );
  }
  if (view.existing !== undefined) {
    out.push(`Current label: ${describeLabel(view.existing)}`);
    out.push(`  Note: ${e(view.existing.notes)}`);
  }
  const { code } = view;
  if (code.kind === 'missing') out.push(`Code: ${code.reason}`);
  if (code.kind === 'window') {
    out.push(`Code (${e(code.path)}):`);
    if (code.window.beyondEnd)
      out.push(
        "  The file is shorter than the finding's line; is the checkout the captured commit?",
      );
    const width = String(
      Math.max(...code.window.lines.map((line) => (line.kind === 'line' ? line.number : 0)), 1),
    ).length;
    for (const line of code.window.lines) {
      out.push(
        line.kind === 'gap'
          ? `  ${' '.repeat(width)}   ... ${String(line.count)} more line(s) of the finding`
          : `${line.inFinding ? '>' : ' '} ${String(line.number).padStart(width)} | ${truncate(e(line.text), view.maxLineLength)}`,
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Keys and help

export const SEVERITY_KEYS: Readonly<Record<string, Severity>> = {
  c: 'critical',
  h: 'high',
  m: 'medium',
  l: 'low',
  i: 'info',
};

export const FIX_CHECK_KEYS: Readonly<Record<string, FixCheck>> = {
  s: 'scanner-clears',
  c: 'compiles',
  r: 'rubric',
};

export const HELP = [
  'Keys',
  '  t  true positive: a real vulnerability, reachable in the app',
  '  f  false positive: not real, or not reachable (expected severity info)',
  '  s  skip for now (it comes back after the rest)',
  '  u  undo the last label of this session',
  '  ?  this help',
  '  q  quit (each label is saved as soon as it is given)',
  'For a true positive, then:',
  `  severity: ${Object.entries(SEVERITY_KEYS)
    .map(([key, severity]) => `${key} ${severity}`)
    .join(', ')}; Enter keeps the suggestion`,
  `  fix check (task 3.7): ${Object.entries(FIX_CHECK_KEYS)
    .map(([key, check]) => `${key} ${check}`)
    .join(', ')}; Enter for none`,
  'Last, a one-line note with the evidence (Enter for none). b goes back a step.',
].join('\n');
