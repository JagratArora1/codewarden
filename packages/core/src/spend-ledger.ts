import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { TRIAGE_PROVIDERS, type TriageProvider } from './config.js';

/**
 * The lifetime spend ledger (D77): one append-only JSON Lines file that every entry point (CLI,
 * worker, MCP server, live evals) shares, so a lifetime cap holds across processes and restarts.
 *
 * A paid call first **reserves** its worst-case cost; the reservation succeeds only if settled
 * spend plus every open reservation plus this one stays within the cap. After the call it is
 * **settled** at the priced usage, or **released** when the API rejected the request unbilled.
 * A reservation that is never settled (a crash, a timeout, a response without usage) keeps
 * counting at its estimate, so the ledger can only over-count. Every read and write happens under
 * an exclusive lock file next to the ledger, so two processes can't both take the last dollar.
 * Entries hold IDs, models, token counts and amounts only: never prompts, code or output.
 */

export const SPEND_SOURCES = ['cli', 'worker', 'mcp', 'eval'] as const;
export type SpendSource = (typeof SPEND_SOURCES)[number];

/** The ledger could not be read, written or locked; paid calls are refused until it can. */
export class SpendLedgerError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'SpendLedgerError';
  }
}

const usd = z.number().min(0).max(1_000_000);
const tokens = z.number().int().min(0);
const entryId = z.uuid();
const at = z.iso.datetime();
const model = z.string().min(1).max(100);
const provider = z.enum(TRIAGE_PROVIDERS);
const source = z.enum(SPEND_SOURCES);

export const SpendLedgerEntrySchema = z.discriminatedUnion('type', [
  z.strictObject({
    v: z.literal(1),
    type: z.literal('reserve'),
    id: entryId,
    at,
    provider,
    source,
    model,
    usd,
  }),
  z.strictObject({
    v: z.literal(1),
    type: z.literal('settle'),
    id: entryId,
    at,
    model,
    usd,
    inputTokens: tokens,
    cacheReadTokens: tokens,
    cacheWriteTokens: tokens,
    outputTokens: tokens,
  }),
  z.strictObject({ v: z.literal(1), type: z.literal('release'), id: entryId, at }),
  z.strictObject({
    v: z.literal(1),
    type: z.literal('exhausted'),
    at,
    provider,
    source,
    limitUsd: usd,
  }),
]);
export type SpendLedgerEntry = z.infer<typeof SpendLedgerEntrySchema>;

export interface SpendTotals {
  /** Settled calls plus open reservations: what the cap is checked against. */
  readonly committedUsd: number;
  readonly settledUsd: number;
  /** Reservations neither settled nor released (in flight, or left by a crash or a timeout). */
  readonly openReservations: number;
  /** Entry points that have had a call refused by the cap for this provider. */
  readonly exhaustedSources: readonly SpendSource[];
}

export interface ReserveRequest {
  readonly provider: TriageProvider;
  readonly model: string;
  readonly source: SpendSource;
  /** The call's worst-case cost. */
  readonly usd: number;
  readonly limitUsd: number;
}

export type ReserveResult =
  | { readonly ok: true; readonly id: string; readonly totals: SpendTotals }
  | {
      readonly ok: false;
      readonly totals: SpendTotals;
      /** This refusal is the first ever for its entry point (an `exhausted` entry was written). */
      readonly firstForSource: boolean;
    };

export interface SettleRecord {
  readonly model: string;
  readonly usd: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
}

export interface SpendLedger {
  readonly path: string;
  totals(provider: TriageProvider): Promise<SpendTotals>;
  /** Reserve `usd` if the provider's committed spend plus `usd` stays within `limitUsd`. */
  reserve(request: ReserveRequest): Promise<ReserveResult>;
  settle(id: string, record: SettleRecord): Promise<void>;
  /** The call was rejected before any work (an HTTP 4xx): it costs nothing. */
  release(id: string): Promise<void>;
}

export function computeTotals(
  entries: readonly SpendLedgerEntry[],
  forProvider: TriageProvider,
): SpendTotals {
  const reserved = new Map<string, number>();
  const settled = new Map<string, number>();
  const released = new Set<string>();
  const exhausted = new Set<SpendSource>();
  for (const entry of entries) {
    switch (entry.type) {
      case 'reserve':
        if (entry.provider === forProvider) reserved.set(entry.id, entry.usd);
        break;
      case 'settle':
        settled.set(entry.id, entry.usd);
        break;
      case 'release':
        released.add(entry.id);
        break;
      case 'exhausted':
        if (entry.provider === forProvider) exhausted.add(entry.source);
        break;
    }
  }
  let committedUsd = 0;
  let settledUsd = 0;
  let openReservations = 0;
  for (const [id, estimate] of reserved) {
    const actual = settled.get(id);
    if (actual !== undefined) {
      committedUsd += actual;
      settledUsd += actual;
    } else if (!released.has(id)) {
      committedUsd += estimate;
      openReservations += 1;
    }
  }
  return {
    committedUsd,
    settledUsd,
    openReservations,
    exhaustedSources: SPEND_SOURCES.filter((name) => exhausted.has(name)),
  };
}

export interface FileSpendLedgerOptions {
  readonly path: string;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** How long to wait for the lock before failing. Default 15 s. */
  readonly lockTimeoutMs?: number;
  /** A lock file older than this was left by a crashed process and is removed. Default 30 s. */
  readonly staleLockMs?: number;
}

const errnoCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

/** The file ledger, which can also hand over its entries (for `npm run ledger:import-file`). */
export interface FileSpendLedger extends SpendLedger {
  /** Every entry, validated, read under the lock; a missing file has none. */
  entries(): Promise<SpendLedgerEntry[]>;
}

/** The ledger in a local file (default `~/.codewarden/spend-ledger.jsonl`). */
export function createFileSpendLedger(options: FileSpendLedgerOptions): FileSpendLedger {
  const { path } = options;
  const lockPath = `${path}.lock`;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? randomUUID;
  const lockTimeoutMs = options.lockTimeoutMs ?? 15_000;
  const staleLockMs = options.staleLockMs ?? 30_000;

  async function withLock<T>(work: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + lockTimeoutMs;
    try {
      await mkdir(dirname(path), { recursive: true });
    } catch (error) {
      throw new SpendLedgerError('the spend ledger directory could not be created', {
        cause: error,
      });
    }
    for (;;) {
      try {
        const handle = await open(lockPath, 'wx', 0o600);
        await handle.close();
        break;
      } catch (error) {
        const code = errnoCode(error);
        // EPERM: Windows refuses to create a file another process is deleting.
        if (code !== 'EEXIST' && code !== 'EPERM') {
          throw new SpendLedgerError('the spend ledger could not be locked', { cause: error });
        }
        const info = await stat(lockPath).catch(() => undefined);
        if (info !== undefined && Date.now() - info.mtimeMs > staleLockMs) {
          await rm(lockPath, { force: true });
          continue;
        }
        if (Date.now() > deadline) throw new SpendLedgerError('the spend ledger stayed locked');
        await delay(10 + Math.floor(Math.random() * 40));
      }
    }
    try {
      return await work();
    } finally {
      await rm(lockPath, { force: true });
    }
  }

  async function readEntries(): Promise<SpendLedgerEntry[]> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return [];
      throw new SpendLedgerError('the spend ledger could not be read', { cause: error });
    }
    const entries: SpendLedgerEntry[] = [];
    for (const [index, line] of text.split('\n').entries()) {
      if (line.trim() === '') continue;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        throw new SpendLedgerError(`line ${String(index + 1)} of the spend ledger is not JSON`);
      }
      const parsed = SpendLedgerEntrySchema.safeParse(json);
      if (!parsed.success) {
        throw new SpendLedgerError(
          `line ${String(index + 1)} of the spend ledger is not a valid entry`,
        );
      }
      entries.push(parsed.data);
    }
    return entries;
  }

  /** Never writes a line `readEntries` would reject (a NaN cost would block every later call). */
  async function append(entry: SpendLedgerEntry): Promise<void> {
    const checked = SpendLedgerEntrySchema.safeParse(entry);
    if (!checked.success) throw new SpendLedgerError('refused to write an invalid ledger entry');
    try {
      await appendFile(path, `${JSON.stringify(checked.data)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch (error) {
      throw new SpendLedgerError('the spend ledger could not be written', { cause: error });
    }
  }

  const stamp = (): string => now().toISOString();

  return {
    path,
    entries: () => withLock(readEntries),
    totals: (forProvider) => withLock(async () => computeTotals(await readEntries(), forProvider)),
    reserve: (request) =>
      withLock(async (): Promise<ReserveResult> => {
        const entries = await readEntries();
        const totals = computeTotals(entries, request.provider);
        if (
          Number.isFinite(request.usd) &&
          request.usd >= 0 &&
          totals.committedUsd + request.usd <= request.limitUsd
        ) {
          const id = newId();
          await append({
            v: 1,
            type: 'reserve',
            id,
            at: stamp(),
            provider: request.provider,
            source: request.source,
            model: request.model.slice(0, 100),
            usd: request.usd,
          });
          return { ok: true, id, totals };
        }
        const firstForSource = !totals.exhaustedSources.includes(request.source);
        if (firstForSource) {
          await append({
            v: 1,
            type: 'exhausted',
            at: stamp(),
            provider: request.provider,
            source: request.source,
            limitUsd: request.limitUsd,
          });
        }
        return { ok: false, totals, firstForSource };
      }),
    settle: (id, record) =>
      withLock(() =>
        append({
          v: 1,
          type: 'settle',
          id,
          at: stamp(),
          model: record.model.slice(0, 100),
          usd: record.usd,
          inputTokens: record.inputTokens,
          cacheReadTokens: record.cacheReadTokens,
          cacheWriteTokens: record.cacheWriteTokens,
          outputTokens: record.outputTokens,
        }),
      ),
    release: (id) => withLock(() => append({ v: 1, type: 'release', id, at: stamp() })),
  };
}

/**
 * Every entry of the ledger file at `path`, validated exactly as the file ledger reads them, under
 * its lock (so a concurrent append is never half-read). A missing file has no entries; a corrupt
 * one throws `SpendLedgerError`. Used to seed the Postgres ledger (`npm run ledger:import-file`).
 */
export function readSpendLedgerEntries(path: string): Promise<SpendLedgerEntry[]> {
  return createFileSpendLedger({ path }).entries();
}
