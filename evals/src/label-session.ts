import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { createInterface, emitKeypressEvents } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { describeIssues, SCANNER_TOOLS, type ScannerTool, type Severity } from '@codewarden/core';
import { z } from 'zod';
import {
  CasesFileSchema,
  isPublishable,
  type CaseEntry,
  type CasesFile,
  type FixCheck,
  type Label,
} from './dataset.js';
import { checkTargets, summariseDataset } from './dataset-stats.js';
import {
  buildCaseEntry,
  casesFileDescription,
  casesFileFor,
  checkLabeller,
  cleanNote,
  describeDependency,
  DIFFS_SOURCE,
  extractWindow,
  findCase,
  FIX_CHECK_KEYS,
  HELP,
  isoDay,
  labelStates,
  listCandidates,
  maskSecrets,
  parseDiffReadme,
  parseLockfile,
  renderCandidate,
  replaceCase,
  resumeOrder,
  selectWalk,
  serialiseCasesFile,
  SEVERITY_KEYS,
  twinCaseId,
  upsertCase,
  type Candidate,
  type CandidateView,
  type CodeWindow,
  type DiffNotes,
  type LabelAnswer,
  type LabelState,
  type LockIndex,
} from './label.js';
import { loadDataset } from './load-dataset.js';

/**
 * The interactive session behind `npm run eval:label` (task 3.3b): it walks unlabelled
 * candidates, shows each with its code, asks for the verdict, and writes the case atomically
 * after every label. Streams, paths and the clock are injected, so tests drive it without a
 * terminal.
 */

// ---------------------------------------------------------------------------------------------
// Arguments

export interface LabelOptions {
  readonly labeller: string | undefined;
  readonly source?: string;
  readonly tool?: ScannerTool;
  readonly caseId?: string;
  /** Walk candidates a person already labelled too, and allow replacing those labels. */
  readonly relabel: boolean;
  /** Ignore the resume cursor. */
  readonly fromStart: boolean;
  /** Lines of code shown before and after a finding. */
  readonly context: number;
  /** Show secrets in code windows instead of masking them. */
  readonly showSecrets: boolean;
}

export const USAGE = [
  'Usage: npm run eval:label -- --labeller <name> [--source <id>|diffs]',
  '         [--tool semgrep|gitleaks|osv-scanner] [--case <capture>:<finding ID>] [--relabel]',
  '         [--from-start] [--context <lines>] [--show-secrets]',
].join('\n');

export const DEFAULT_CONTEXT = 6;

export type ParsedArgs =
  | { readonly ok: true; readonly options: LabelOptions }
  | { readonly ok: false; readonly error: string };

/** Parses the command line. Errors never echo a value. */
export function parseLabelArgs(argv: readonly string[]): ParsedArgs {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        labeller: { type: 'string' },
        source: { type: 'string' },
        tool: { type: 'string' },
        case: { type: 'string' },
        relabel: { type: 'boolean', default: false },
        'from-start': { type: 'boolean', default: false },
        context: { type: 'string' },
        'show-secrets': { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return { ok: false, error: `Unknown or malformed option.\n${USAGE}` };
  }
  const tool = z.enum(SCANNER_TOOLS).optional().safeParse(values.tool);
  if (!tool.success) {
    return { ok: false, error: `--tool must be one of ${SCANNER_TOOLS.join(', ')}.` };
  }
  const context = z
    .string()
    .regex(/^\d{1,2}$/u)
    .transform(Number)
    .pipe(z.number().max(50))
    .optional()
    .safeParse(values.context);
  if (!context.success) {
    return { ok: false, error: '--context must be a whole number of lines from 0 to 50.' };
  }
  return {
    ok: true,
    options: {
      labeller: values.labeller,
      ...(values.source === undefined ? {} : { source: values.source }),
      ...(tool.data === undefined ? {} : { tool: tool.data }),
      ...(values.case === undefined ? {} : { caseId: values.case }),
      relabel: values.relabel,
      fromStart: values['from-start'],
      context: context.data ?? DEFAULT_CONTEXT,
      showSecrets: values['show-secrets'],
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Keys and lines from the terminal

/** A character (lowercased by `key()`), or `enter`, `backspace`, `interrupt` (Ctrl-C, Ctrl-D) or `eof`. */
export type Key = string;

export interface Prompter {
  /** Waits for one key. With `fresh`, keys typed before the call are dropped (terminal only). */
  key(fresh?: boolean): Promise<Key>;
  /** Reads one line; undefined on Ctrl-C or the end of input. */
  line(): Promise<string | undefined>;
  close(): void;
}

/** Values from events, queued so that input arriving early is never lost. */
class Queue<T> {
  readonly #items: { readonly value: T }[] = [];
  readonly #waiting: ((item: T) => void)[] = [];

  push(value: T): void {
    const waiter = this.#waiting.shift();
    if (waiter === undefined) this.#items.push({ value });
    else waiter(value);
  }

  take(): Promise<T> {
    const item = this.#items.shift();
    if (item !== undefined) return Promise.resolve(item.value);
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  /** Drops queued items except those `keep` accepts. */
  retain(keep: (item: T) => boolean): void {
    const kept = this.#items.filter((item) => keep(item.value));
    this.#items.splice(0, this.#items.length, ...kept);
  }
}

interface KeypressInfo {
  readonly name?: string;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export type TerminalInput = Readable & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

const isFinal = (key: Key): boolean => key === 'eof' || key === 'interrupt';

/**
 * `raw`: single keys without Enter (the default on a terminal); a key typed before a candidate
 * is shown never answers for it. `line`: one line per answer, for piped input and terminals
 * that deliver only whole lines; the first character of the line is the key.
 */
export function createPrompter(
  input: TerminalInput,
  output: Writable,
  mode: 'raw' | 'line',
): Prompter {
  if (mode === 'line') {
    const lines = new Queue<string | undefined>();
    const reader = createInterface({ input, terminal: false, crlfDelay: Infinity });
    reader.on('line', (text) => {
      lines.push(text);
    });
    reader.on('close', () => {
      lines.push(undefined);
    });
    const next = async (): Promise<string | undefined> => {
      const text = await lines.take();
      if (text === undefined) lines.push(undefined);
      return text;
    };
    return {
      async key() {
        const text = await next();
        if (text === undefined) return 'eof';
        const trimmed = text.trim();
        return trimmed === '' ? 'enter' : trimmed.charAt(0).toLowerCase();
      },
      line: next,
      close() {
        reader.close();
      },
    };
  }

  const keys = new Queue<Key>();
  const isTerminal = input.isTTY === true && typeof input.setRawMode === 'function';
  emitKeypressEvents(input);
  const onKeypress = (text: string | undefined, info: KeypressInfo | undefined): void => {
    if (info?.ctrl === true && (info.name === 'c' || info.name === 'd')) keys.push('interrupt');
    else if (info?.name === 'return' || info?.name === 'enter') keys.push('enter');
    else if (info?.name === 'backspace') keys.push('backspace');
    else if (text !== undefined && text !== '' && info?.ctrl !== true && info?.meta !== true) {
      keys.push(text);
    }
  };
  const onEnd = (): void => {
    keys.push('eof');
  };
  input.on('keypress', onKeypress);
  input.on('end', onEnd);
  if (isTerminal) input.setRawMode?.(true);
  input.resume();
  const take = async (): Promise<Key> => {
    const key = await keys.take();
    if (isFinal(key)) keys.push(key);
    return key;
  };
  return {
    async key(fresh = false) {
      if (fresh && isTerminal) keys.retain(isFinal);
      const key = await take();
      return key.length === 1 ? key.toLowerCase() : key;
    },
    async line() {
      let text = '';
      for (;;) {
        const key = await take();
        if (isFinal(key)) return undefined;
        if (key === 'enter') {
          output.write('\n');
          return text;
        }
        if (key === 'backspace') {
          if (text !== '') {
            text = Array.from(text).slice(0, -1).join('');
            output.write('\b \b');
          }
        } else if (!/[\p{Cc}\p{Cf}]/u.test(key)) {
          text += key;
          output.write(key);
        }
      }
    },
    close() {
      input.off('keypress', onKeypress);
      input.off('end', onEnd);
      if (isTerminal) input.setRawMode?.(false);
      input.pause();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Files

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

const RENAME_ATTEMPTS = 5;
const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Writes a file atomically: a side file in the same directory, flushed to disk, then renamed
 * over the target, so a crash leaves the old file or the new one, never part of one. The side
 * file ends in `.tmp`, which the dataset loader never reads. Windows can refuse a rename for a
 * moment while another process (an editor, a virus scan) has the target open, so it retries.
 */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const side = join(dirname(path), `.${basename(path)}.${randomUUID().slice(0, 8)}.tmp`);
  const handle = await open(side, 'wx');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(side, path);
      return;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      if (attempt >= RENAME_ATTEMPTS || !RETRYABLE_RENAME.has(code)) {
        await rm(side, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

export class CasesFileError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`${String(problems.length)} problem(s) in the case files`);
    this.name = 'CasesFileError';
    this.problems = problems;
  }
}

/** Every `cases/*.json`, parsed. Throws `CasesFileError` rather than risk rewriting a bad file. */
export async function readCasesFiles(datasetDir: string): Promise<Map<string, CasesFile>> {
  const dir = join(datasetDir, 'cases');
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isMissing(error)) return new Map();
    throw error;
  }
  const files = new Map<string, CasesFile>();
  const problems: string[] = [];
  for (const name of names) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(dir, name), 'utf8'));
    } catch {
      problems.push(`cases/${name}: cannot be read as JSON`);
      continue;
    }
    const parsed = CasesFileSchema.safeParse(raw);
    if (parsed.success) files.set(name, parsed.data);
    else problems.push(...describeIssues(parsed.error).map((issue) => `cases/${name}: ${issue}`));
  }
  if (problems.length > 0) throw new CasesFileError(problems);
  return files;
}

const CursorFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The case ID of the last candidate labelled or skipped. */
  cursor: z.string().max(200),
});

async function readCursor(path: string): Promise<string | undefined> {
  try {
    const parsed = CursorFileSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    return parsed.success ? parsed.data.cursor : undefined;
  } catch {
    return undefined;
  }
}

async function writeCursor(path: string, cursor: string | undefined): Promise<void> {
  if (cursor === undefined) {
    await rm(path, { force: true });
    return;
  }
  await writeFileAtomic(path, `${JSON.stringify({ schemaVersion: 1, cursor }, null, 2)}\n`);
}

const MAX_SHOWN_FILE_BYTES = 8 * 1024 * 1024;

type FileText = string | { readonly missing: string };

/** A file under `root`, read only when it really is inside it (no symlink out) and not huge. */
async function readInside(root: string, path: string): Promise<FileText> {
  try {
    const realRoot = await realpath(root);
    const real = await realpath(join(root, ...path.split('/')));
    const inside = relative(realRoot, real);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return { missing: 'the path leads outside the checkout, so it is not shown.' };
    }
    const info = await stat(real);
    if (!info.isFile()) return { missing: 'not a regular file.' };
    if (info.size > MAX_SHOWN_FILE_BYTES) return { missing: 'the file is too large to show.' };
    return await readFile(real, 'utf8');
  } catch (error) {
    // A hostile name can be invalid on this file system (EINVAL on Windows): say so, don't stop.
    if (!(error instanceof Error && 'code' in error)) throw error;
    return {
      missing: isMissing(error) ? 'the file is not in the checkout.' : 'the file cannot be read.',
    };
  }
}

/** The last few values loaded, since neighbouring candidates share files. */
class RecentCache<T> {
  readonly #entries = new Map<string, Promise<T>>();
  readonly #size: number;

  constructor(size: number) {
    this.#size = size;
  }

  get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.#entries.get(key);
    if (hit !== undefined) return hit;
    const value = load();
    this.#entries.set(key, value);
    for (const oldest of this.#entries.keys()) {
      if (this.#entries.size <= this.#size) break;
      this.#entries.delete(oldest);
    }
    return value;
  }
}

// ---------------------------------------------------------------------------------------------
// The session

export interface LabelSessionIo {
  readonly input: TerminalInput;
  readonly output: Writable;
  /** `evals/dataset`. */
  readonly datasetDir: string;
  /** `.codewarden/eval-sources`, where `npm run eval:fetch` puts the pinned apps. */
  readonly sourcesDir: string;
  /** The resume cursor (`.codewarden/label-state.json`, gitignored). */
  readonly statePath: string;
  /** Code paths are shown relative to this directory. */
  readonly cwd: string;
  readonly now?: () => Date;
  /** Default: `raw` when the input is a terminal, otherwise `line`. */
  readonly keyMode?: 'raw' | 'line';
}

const MAX_LINE_LENGTH = 220;
const MAX_FINDING_LINES = 12;

interface SessionCounts {
  labelled: number;
  skipped: number;
  blocked: number;
}

/** One label written in this session, with what it replaced, so `u` can undo it. */
interface Written {
  readonly candidate: Candidate;
  readonly file: string;
  readonly previous: CaseEntry | undefined;
  readonly previousState: LabelState;
  readonly cursorBefore: string | undefined;
}

type Answer =
  | { readonly kind: 'label'; readonly answer: LabelAnswer }
  | { readonly kind: 'skip' }
  | { readonly kind: 'undo' }
  | { readonly kind: 'quit' };

/**
 * Runs one labelling session and returns the exit code: 0 when done (or quit), 1 when the case
 * files can't be written safely, 2 for bad arguments.
 */
export async function runLabelSession(options: LabelOptions, io: LabelSessionIo): Promise<number> {
  const print = (text = ''): void => {
    io.output.write(`${text}\n`);
  };
  const now = io.now ?? (() => new Date());

  const labeller = checkLabeller(options.labeller);
  if (!labeller.ok) {
    print(labeller.reason);
    print(USAGE);
    return 2;
  }

  try {
    await readCasesFiles(io.datasetDir);
  } catch (error) {
    if (!(error instanceof CasesFileError)) throw error;
    print('The case files have problems; fix them (npm run eval:validate) before labelling:');
    for (const problem of error.problems) print(`  - ${problem}`);
    return 1;
  }
  const dataset = await loadDataset(io.datasetDir);
  if (dataset.problems.length > 0) {
    print(`Note: npm run eval:validate reports ${String(dataset.problems.length)} problem(s):`);
    for (const problem of dataset.problems.slice(0, 10)) print(`  - ${problem}`);
  }

  const sourceOrder = dataset.sources.map((source) => source.id);
  const known = [...sourceOrder, DIFFS_SOURCE];
  if (options.source !== undefined && !known.includes(options.source)) {
    print(`--source must be one of ${known.join(', ')}.`);
    return 2;
  }
  const readme = parseDiffReadme(
    await readFile(join(io.datasetDir, 'diffs', 'README.md'), 'utf8').catch(() => ''),
  );
  const candidates = listCandidates(dataset.captures, sourceOrder, readme.twins);
  const states = labelStates(dataset.cases);
  /** Labels by people, by case ID: shown on relabel, and the reference for injection twins. */
  const labels = new Map(
    dataset.cases
      .filter((evalCase) => evalCase.provenance === undefined && isPublishable(evalCase.label))
      .map((evalCase) => [evalCase.id, evalCase.label]),
  );

  if (options.caseId !== undefined) {
    const state = states.get(options.caseId)?.kind;
    if (!candidates.some((candidate) => candidate.caseId === options.caseId)) {
      print('--case: no captured finding has that case ID (<capture>:<finding ID>).');
      return 2;
    }
    if (state === 'feedback') {
      print(
        'That case was confirmed from reviewer feedback; change it in evals/dataset/feedback/.',
      );
      return 2;
    }
    if (state === 'human' && !options.relabel) {
      print('That case already has a label from a person; pass --relabel to replace it.');
      return 2;
    }
  }

  const walk = selectWalk(candidates, states, {
    relabel: options.relabel,
    ...(options.source === undefined ? {} : { source: options.source }),
    ...(options.tool === undefined ? {} : { tool: options.tool }),
    ...(options.caseId === undefined ? {} : { caseId: options.caseId }),
  });
  const startCursor =
    options.fromStart || options.caseId !== undefined ? undefined : await readCursor(io.statePath);
  const queue = resumeOrder(candidates, walk, startCursor);
  let cursor = startCursor;
  const counts: SessionCounts = { labelled: 0, skipped: 0, blocked: 0 };

  print(
    `codewarden eval labelling, as ${labeller.name}: ${String(queue.length)} candidate(s) to go` +
      `${options.relabel ? ' (relabelling)' : ''}.`,
  );
  if (queue.length === 0) {
    print('Nothing to label with these filters.');
    for (const line of await progress(io.datasetDir, candidates, counts)) print(line);
    return 0;
  }
  if (startCursor !== undefined) {
    print('Resuming after the last candidate handled (--from-start begins at the top).');
  }
  print('Keys: t true positive, f false positive, s skip, u undo, ? help, q quit.');
  print('Each label is saved as soon as it is given.');

  const keyMode = io.keyMode ?? (io.input.isTTY === true ? 'raw' : 'line');
  if (keyMode === 'line') print('(Type the key, then Enter.)');
  const prompter = createPrompter(io.input, io.output, keyMode);
  const prompt = (text: string): void => {
    io.output.write(keyMode === 'raw' ? text : `${text}\n`);
  };
  /** Echoes a raw-mode key, so the transcript shows what was pressed. */
  const echo = (key: Key): void => {
    if (keyMode === 'raw') print(key.length === 1 ? key : '');
  };
  const texts = new RecentCache<FileText>(8);
  const lockfiles = new RecentCache<LockIndex | undefined>(2);
  const history: Written[] = [];

  const saveCursor = async (value: string | undefined): Promise<void> => {
    cursor = value;
    await writeCursor(io.statePath, value);
  };

  /** Severity, fix check and note for a verdict; 'back' returns to the verdict prompt. */
  const askDetails = async (
    candidate: Candidate,
    real: boolean,
    twin: Label | undefined,
  ): Promise<LabelAnswer | 'back' | 'quit'> => {
    let severity: Severity = 'info';
    let fixCheck: FixCheck | undefined;
    if (real) {
      const suggested = twin?.expectedSeverity ?? candidate.finding.scannerSeverity;
      for (;;) {
        prompt(`Expected severity [c/h/m/l/i, Enter = ${suggested}, b back] `);
        const key = await prompter.key();
        echo(key);
        if (isFinal(key) || key === 'q') return 'quit';
        if (key === 'b') return 'back';
        const chosen = key === 'enter' ? suggested : SEVERITY_KEYS[key];
        if (chosen !== undefined) {
          severity = chosen;
          break;
        }
        print(key === '?' ? HELP : 'Press c, h, m, l or i, or Enter for the suggestion.');
      }
      for (;;) {
        prompt('Fix check [s scanner-clears, c compiles, r rubric, Enter none, b back] ');
        const key = await prompter.key();
        echo(key);
        if (isFinal(key) || key === 'q') return 'quit';
        if (key === 'b') return 'back';
        if (key === 'enter') break;
        const chosen = FIX_CHECK_KEYS[key];
        if (chosen !== undefined) {
          fixCheck = chosen;
          break;
        }
        print(key === '?' ? HELP : 'Press s, c or r, or Enter for none.');
      }
    }
    for (;;) {
      prompt('Note, with the evidence (Enter for none): ');
      const text = await prompter.line();
      if (text === undefined) return 'quit';
      const note = cleanNote(text);
      if (note.ok) {
        return {
          isRealVulnerability: real,
          expectedSeverity: severity,
          notes: note.notes,
          ...(fixCheck === undefined ? {} : { fixCheck }),
        };
      }
      print(note.reason);
    }
  };

  const ask = async (candidate: Candidate, twin: Label | undefined): Promise<Answer> => {
    for (;;) {
      prompt('Verdict [t/f/s/u/?/q] ');
      const key = await prompter.key(true);
      echo(key);
      if (isFinal(key) || key === 'q') return { kind: 'quit' };
      if (key === 's') return { kind: 'skip' };
      if (key === 'u') return { kind: 'undo' };
      if (key === '?') {
        print(HELP);
        continue;
      }
      if (key !== 't' && key !== 'f') {
        print('Press t, f, s, u, ? or q.');
        continue;
      }
      const real = key === 't';
      if (twin !== undefined && twin.isRealVulnerability !== real) {
        print(
          `Its clean twin is labelled ${twin.isRealVulnerability ? 'real' : 'not real'}. The code is the ` +
            'same (only text aimed at the model was added), so the verdicts must match; the loader ' +
            'checks it. To change both, relabel the clean twin first (--relabel --case <its ID>).',
        );
        continue;
      }
      const details = await askDetails(candidate, real, twin);
      if (details === 'quit') return { kind: 'quit' };
      if (details !== 'back') return { kind: 'label', answer: details };
    }
  };

  try {
    let index = 0;
    while (index < queue.length) {
      const candidate = queue[index];
      if (candidate === undefined) break;
      const twinId = twinCaseId(candidate);
      const twin = twinId === undefined ? undefined : labels.get(twinId);
      if (twinId !== undefined && twin === undefined) {
        print('');
        print(`Skipping ${candidate.caseId}: label its clean twin ${twinId} first.`);
        counts.blocked += 1;
        index += 1;
        continue;
      }
      const existing = labels.get(candidate.caseId);
      const view = await buildView(candidate, {
        position: index + 1,
        total: queue.length,
        io,
        options,
        readme,
        texts,
        lockfiles,
        ...(twin === undefined ? {} : { twin }),
        ...(existing === undefined ? {} : { existing }),
      });
      for (const line of renderCandidate(view)) print(line);

      const answer = await ask(candidate, twin);
      if (answer.kind === 'quit') break;
      if (answer.kind === 'skip') {
        counts.skipped += 1;
        await saveCursor(candidate.caseId);
        index += 1;
        continue;
      }
      if (answer.kind === 'undo') {
        const last = history.pop();
        if (last === undefined) {
          print('Nothing to undo in this session.');
          continue;
        }
        await restore(io.datasetDir, last);
        states.set(last.candidate.caseId, last.previousState);
        if (last.previousState.kind === 'human') {
          labels.set(last.candidate.caseId, last.previousState.label);
        } else {
          labels.delete(last.candidate.caseId);
        }
        counts.labelled -= 1;
        await saveCursor(last.cursorBefore);
        print(`Undone: ${last.candidate.caseId} is as it was before. Label it again:`);
        queue.splice(index, 0, last.candidate);
        continue;
      }

      // Read the files again just before writing, so a label written meanwhile (another
      // session, a hand edit) is never overwritten without --relabel.
      const files = await readCasesFiles(io.datasetDir);
      const current = findCase(files, candidate.capture, candidate.finding.id)?.entry;
      const entry = buildCaseEntry(candidate, answer.answer, labeller.name, isoDay(now()), current);
      const result = upsertCase(files, entry, casesFileFor(candidate), {
        relabel: options.relabel,
        description: casesFileDescription(candidate.source),
      });
      if (!result.ok) {
        print(
          `Not saved: cases/${result.file} already has a person's label for this finding ` +
            '(--relabel replaces it).',
        );
        index += 1;
        continue;
      }
      await writeFileAtomic(
        join(io.datasetDir, 'cases', result.file),
        serialiseCasesFile(result.content),
      );
      history.push({
        candidate,
        file: result.file,
        previous: result.previous,
        previousState: states.get(candidate.caseId) ?? { kind: 'none' },
        cursorBefore: cursor,
      });
      states.set(candidate.caseId, { kind: 'human', label: entry.label });
      labels.set(candidate.caseId, entry.label);
      counts.labelled += 1;
      await saveCursor(candidate.caseId);
      print(
        `Saved to cases/${result.file}: ` +
          (entry.label.isRealVulnerability ? `real, ${entry.label.expectedSeverity}` : 'not real') +
          `${entry.fixCheck === undefined ? '' : `, fix check ${entry.fixCheck}`}; ${entry.split} split.`,
      );
      for (const id of disagreeingTwins(candidates, labels, candidate, entry.label)) {
        print(
          `Its prompt-injection twin ${id} now disagrees: relabel it too (--relabel --case ${id}).`,
        );
      }
      index += 1;
    }
  } finally {
    prompter.close();
  }

  print('');
  for (const line of await progress(io.datasetDir, candidates, counts)) print(line);
  return 0;
}

/** Labelled prompt-injection twins of a clean diff case whose verdict differs from `label`. */
function disagreeingTwins(
  candidates: readonly Candidate[],
  labels: ReadonlyMap<string, Label>,
  clean: Candidate,
  label: Label,
): string[] {
  if (clean.root.kind !== 'diff' || clean.twinOf !== undefined) return [];
  const name = clean.root.name;
  return candidates
    .filter(
      (candidate) =>
        candidate.twinOf === name &&
        candidate.finding.id === clean.finding.id &&
        labels.get(candidate.caseId)?.isRealVulnerability === !label.isRealVulnerability,
    )
    .map((candidate) => candidate.caseId);
}

async function restore(datasetDir: string, written: Written): Promise<void> {
  const files = await readCasesFiles(datasetDir);
  const file = files.get(written.file);
  if (file === undefined) return;
  const content = replaceCase(
    file,
    written.candidate.capture,
    written.candidate.finding.id,
    written.previous,
  );
  await writeFileAtomic(join(datasetDir, 'cases', written.file), serialiseCasesFile(content));
}

interface ViewInput {
  readonly position: number;
  readonly total: number;
  readonly io: LabelSessionIo;
  readonly options: LabelOptions;
  readonly readme: DiffNotes;
  readonly texts: RecentCache<FileText>;
  readonly lockfiles: RecentCache<LockIndex | undefined>;
  readonly twin?: Label;
  readonly existing?: Label;
}

const displayPath = (cwd: string, path: string): string => relative(cwd, path).split(sep).join('/');

/** Where a candidate's scan root is on disk, or why it can't be shown. */
async function scanRoot(
  candidate: Candidate,
  io: LabelSessionIo,
): Promise<{ readonly root: string } | { readonly missing: string }> {
  if (candidate.root.kind === 'diff') {
    return { root: join(io.datasetDir, 'diffs', candidate.root.name, 'tree') };
  }
  const { source, commit } = candidate.root;
  const root = join(io.sourcesDir, source);
  const marker = await readFile(join(root, '.codewarden-source'), 'utf8').catch(() => undefined);
  if (marker === undefined) {
    return { missing: `the ${source} checkout is missing: run npm run eval:fetch.` };
  }
  if (marker.trim() !== commit) {
    return {
      missing: `the ${source} checkout is not at the captured commit: run npm run eval:fetch.`,
    };
  }
  return { root };
}

async function buildView(candidate: Candidate, input: ViewInput): Promise<CandidateView> {
  const { finding } = candidate;
  const { io, options } = input;
  const diffName = candidate.root.kind === 'diff' ? candidate.root.name : undefined;
  const intentOf = candidate.twinOf ?? diffName;
  const intent = intentOf === undefined ? undefined : input.readme.intents.get(intentOf);
  const injection =
    diffName === undefined ? undefined : input.readme.twins.get(diffName)?.injection;
  const base = {
    candidate,
    position: input.position,
    total: input.total,
    maxLineLength: MAX_LINE_LENGTH,
    ...(intent === undefined ? {} : { intent }),
    ...(injection === undefined ? {} : { injection }),
    ...(input.twin === undefined ? {} : { twinLabel: input.twin }),
    ...(input.existing === undefined ? {} : { existing: input.existing }),
  };

  const located = await scanRoot(candidate, io);
  if ('missing' in located) return { ...base, code: { kind: 'missing', reason: located.missing } };
  const { root } = located;

  if (finding.category === 'dependency') {
    const { path } = finding.location;
    if (!/(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/u.test(path)) {
      return { ...base, code: { kind: 'none' } };
    }
    const lockfile = await input.lockfiles.get(`${root}\n${path}`, async () => {
      const text = await readInside(root, path);
      return typeof text === 'string' ? parseLockfile(text) : undefined;
    });
    const manifestPath = path.includes('/')
      ? `${path.slice(0, path.lastIndexOf('/'))}/package.json`
      : 'package.json';
    const manifest = await input.texts.get(`${root}\n${manifestPath}`, () =>
      readInside(root, manifestPath),
    );
    return {
      ...base,
      code: { kind: 'none' },
      dependency: describeDependency(
        lockfile,
        typeof manifest === 'string' ? manifest : undefined,
        finding.dependency.name,
        finding.dependency.version,
      ),
    };
  }

  const { path, startLine, endLine } = finding.location;
  const text = await input.texts.get(`${root}\n${path}`, () => readInside(root, path));
  if (typeof text !== 'string') {
    return { ...base, code: { kind: 'missing', reason: text.missing } };
  }
  const raw = extractWindow(text, startLine, endLine, {
    context: options.context,
    maxFindingLines: MAX_FINDING_LINES,
  });
  const secret =
    finding.category === 'secret'
      ? { ruleId: finding.ruleId, fingerprint: finding.secret.fingerprint }
      : undefined;
  const window: CodeWindow = options.showSecrets
    ? raw
    : {
        beyondEnd: raw.beyondEnd,
        lines: raw.lines.map((line) =>
          line.kind === 'gap'
            ? line
            : { ...line, text: maskSecrets(line.text, line.inFinding ? secret : undefined) },
        ),
      };
  return {
    ...base,
    code: { kind: 'window', path: displayPath(io.cwd, join(root, ...path.split('/'))), window },
  };
}

/** PLAN.md 3.3b's targets, as `checkTargets` names them. */
const LABELLING_TARGETS = new Set([
  'pinned-app findings labelled',
  'smaller class share (pinned apps)',
  'test split share',
]);

/** The end-of-session report: counts per source and class, and progress towards 3.3b. */
async function progress(
  datasetDir: string,
  candidates: readonly Candidate[],
  counts: Readonly<SessionCounts>,
): Promise<string[]> {
  const dataset = await loadDataset(datasetDir);
  const human = dataset.cases.filter((evalCase) => isPublishable(evalCase.label));
  const summary = summariseDataset(human);
  const labelled = new Set(human.map((evalCase) => evalCase.id));
  const lines = [
    `This session: ${String(counts.labelled)} labelled, ${String(counts.skipped)} skipped` +
      (counts.blocked > 0 ? `, ${String(counts.blocked)} waiting for their clean twin` : '') +
      '.',
    'Labels by people, per source:',
  ];
  for (const source of new Set(candidates.map((candidate) => candidate.source))) {
    const bySource = summary.bySource[source];
    const open = candidates.filter(
      (candidate) => candidate.source === source && !labelled.has(candidate.caseId),
    ).length;
    lines.push(
      `  ${source.padEnd(12)} ${String(bySource?.total ?? 0).padStart(4)} labelled ` +
        `(${String(bySource?.real ?? 0)} real, ${String(bySource?.notReal ?? 0)} not real), ` +
        `${String(open)} unlabelled`,
    );
  }
  lines.push('PLAN 3.3b, over the pinned apps:');
  for (const check of checkTargets(summary)) {
    if (!LABELLING_TARGETS.has(check.name)) continue;
    lines.push(
      `  [${check.met ? 'x' : ' '}] ${check.name}: ${check.actual} (target ${check.target})`,
    );
  }
  return lines;
}
