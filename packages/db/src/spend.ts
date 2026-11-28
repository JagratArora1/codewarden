import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  computeTotals,
  SpendLedgerEntrySchema,
  SpendLedgerError,
  type ReserveResult,
  type SpendLedger,
  type SpendLedgerEntry,
  type SpendTotals,
  type TriageProvider,
} from '@codewarden/core';
import type { Db } from './client.js';
import { triageSpend } from './schema.js';

/**
 * The lifetime spend ledger in Postgres (D77, migration 0003), for runs that share no disk: the
 * hosted mode's GitHub Actions runners start with an empty home directory, so the file ledger
 * would restart the cap at zero on every run. Same interface and arithmetic as the file ledger
 * (`computeTotals`): a call reserves its worst-case cost, then settles or releases it.
 *
 * Every write runs in a transaction under one advisory lock, so two runs can't both take the last
 * slice of the budget. Until the file ledger has been imported (a `seed` row), `reserve` and
 * `totals` throw `SpendLedgerError`: a fresh database never restarts the cap at zero, and the
 * orchestrator turns the refusal into needs_human.
 */

/** What `SpendLedger.path` reports for this ledger (no connection details). */
export const PG_SPEND_LEDGER_PATH = 'postgres:triage_spend';

/** Distinct from the migrator's key (7_262_646_577). */
const SPEND_LOCK_KEY = 7_262_646_578;

export const NOT_SEEDED_MESSAGE =
  'the Postgres spend ledger has not been seeded; run npm run ledger:import-file';

type SpendRow = typeof triageSpend.$inferSelect;
type SpendInsert = typeof triageSpend.$inferInsert;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * A row as the file ledger's entry, validated with the file's own schema (rows are a boundary).
 * `seed` rows are markers, not entries: undefined.
 */
export function spendEntryFromRow(row: SpendRow): SpendLedgerEntry | undefined {
  const at = row.at.toISOString();
  let candidate: Record<string, unknown>;
  switch (row.kind) {
    case 'seed':
      return undefined;
    case 'reserve':
      candidate = {
        v: 1,
        type: 'reserve',
        id: row.entryId,
        at,
        provider: row.provider,
        source: row.source,
        model: row.model,
        usd: row.usd,
      };
      break;
    case 'settle':
      candidate = {
        v: 1,
        type: 'settle',
        id: row.entryId,
        at,
        model: row.model,
        usd: row.usd,
        inputTokens: row.inputTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        outputTokens: row.outputTokens,
      };
      break;
    case 'release':
      candidate = { v: 1, type: 'release', id: row.entryId, at };
      break;
    case 'exhausted':
      candidate = {
        v: 1,
        type: 'exhausted',
        at,
        provider: row.provider,
        source: row.source,
        limitUsd: row.limitUsd,
      };
      break;
  }
  const parsed = SpendLedgerEntrySchema.safeParse(candidate);
  if (!parsed.success) {
    throw new SpendLedgerError(
      `row ${String(row.id)} of the Postgres spend ledger is not a valid entry`,
    );
  }
  return parsed.data;
}

/** The row that stores `entry`; validated first, so no row the reader would reject is written. */
export function spendRowFromEntry(
  entry: SpendLedgerEntry,
  origin: SpendInsert['origin'],
): SpendInsert {
  const checked = SpendLedgerEntrySchema.safeParse(entry);
  if (!checked.success) throw new SpendLedgerError('refused to write an invalid ledger entry');
  const valid = checked.data;
  const at = new Date(valid.at);
  switch (valid.type) {
    case 'reserve':
      return {
        kind: 'reserve',
        entryId: valid.id,
        at,
        provider: valid.provider,
        source: valid.source,
        model: valid.model,
        usd: valid.usd,
        origin,
      };
    case 'settle':
      return {
        kind: 'settle',
        entryId: valid.id,
        at,
        model: valid.model,
        usd: valid.usd,
        inputTokens: valid.inputTokens,
        cacheReadTokens: valid.cacheReadTokens,
        cacheWriteTokens: valid.cacheWriteTokens,
        outputTokens: valid.outputTokens,
        origin,
      };
    case 'release':
      return { kind: 'release', entryId: valid.id, at, origin };
    case 'exhausted':
      return {
        kind: 'exhausted',
        at,
        provider: valid.provider,
        source: valid.source,
        limitUsd: valid.limitUsd,
        origin,
      };
  }
}

/** The entries among `rows` (seed markers dropped), and whether a seed marker is there. */
export function entriesFromRows(rows: readonly SpendRow[]): {
  readonly seeded: boolean;
  readonly entries: SpendLedgerEntry[];
} {
  return {
    seeded: rows.some((row) => row.kind === 'seed'),
    entries: rows.flatMap((row) => spendEntryFromRow(row) ?? []),
  };
}

/** Totals for every provider, from all rows (seed markers ignored). */
export function totalsByProvider(
  rows: readonly SpendRow[],
): Readonly<Record<TriageProvider, SpendTotals>> {
  const { entries } = entriesFromRows(rows);
  return {
    anthropic: computeTotals(entries, 'anthropic'),
    openai: computeTotals(entries, 'openai'),
  };
}

async function lock(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${SPEND_LOCK_KEY}::bigint)`);
}

/** Database failures become `SpendLedgerError` with fixed text; the driver's error is the cause. */
async function guarded<T>(action: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SpendLedgerError) throw error;
    throw new SpendLedgerError(`the Postgres spend ledger could not be ${action}`, {
      cause: error,
    });
  }
}

async function readRows(executor: Db | Tx): Promise<SpendRow[]> {
  return executor.select().from(triageSpend).orderBy(triageSpend.id);
}

export interface PgSpendLedgerOptions {
  readonly now?: () => Date;
  readonly newId?: () => string;
}

export function createPgSpendLedger(db: Db, options: PgSpendLedgerOptions = {}): SpendLedger {
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? randomUUID;
  const stamp = (): string => now().toISOString();

  const seededEntries = (rows: readonly SpendRow[]): SpendLedgerEntry[] => {
    const { seeded, entries } = entriesFromRows(rows);
    if (!seeded) throw new SpendLedgerError(NOT_SEEDED_MESSAGE);
    return entries;
  };

  /** Appends one entry under the lock. Async, so an invalid entry rejects instead of throwing. */
  const append = async (action: string, entry: SpendLedgerEntry): Promise<void> => {
    const row = spendRowFromEntry(entry, 'postgres');
    await guarded(action, () =>
      db.transaction(async (tx) => {
        await lock(tx);
        await tx.insert(triageSpend).values(row);
      }),
    );
  };

  return {
    path: PG_SPEND_LEDGER_PATH,
    totals: (forProvider) =>
      guarded('read', async () => computeTotals(seededEntries(await readRows(db)), forProvider)),
    reserve: (request) =>
      guarded('written', () =>
        db.transaction(async (tx): Promise<ReserveResult> => {
          await lock(tx);
          const totals = computeTotals(seededEntries(await readRows(tx)), request.provider);
          if (
            Number.isFinite(request.usd) &&
            request.usd >= 0 &&
            totals.committedUsd + request.usd <= request.limitUsd
          ) {
            const id = newId();
            await tx.insert(triageSpend).values(
              spendRowFromEntry(
                {
                  v: 1,
                  type: 'reserve',
                  id,
                  at: stamp(),
                  provider: request.provider,
                  source: request.source,
                  model: request.model.slice(0, 100),
                  usd: request.usd,
                },
                'postgres',
              ),
            );
            return { ok: true, id, totals };
          }
          const firstForSource = !totals.exhaustedSources.includes(request.source);
          if (firstForSource) {
            await tx.insert(triageSpend).values(
              spendRowFromEntry(
                {
                  v: 1,
                  type: 'exhausted',
                  at: stamp(),
                  provider: request.provider,
                  source: request.source,
                  limitUsd: request.limitUsd,
                },
                'postgres',
              ),
            );
          }
          return { ok: false, totals, firstForSource };
        }),
      ),
    settle: (id, record) =>
      append('written', {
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
    release: (id) => append('written', { v: 1, type: 'release', id, at: stamp() }),
  };
}

export interface SpendImportResult {
  /** Entries written by this import. */
  readonly inserted: number;
  /** Entries already in the table (an earlier import, or a duplicate refusal marker). */
  readonly skipped: number;
  /** Committed, settled and open totals per provider after the import. */
  readonly totals: Readonly<Record<TriageProvider, SpendTotals>>;
}

/**
 * Seeds the Postgres ledger from the file ledger's entries (`npm run ledger:import-file`), in one
 * transaction under the ledger's lock: every entry is inserted unless its (kind, ID) is already
 * there, a refusal marker only once per provider and entry point, and a `seed` row is added. Run
 * again, it inserts only entries the file gained since, so nothing is ever counted twice.
 */
export async function importFileSpendLedger(
  db: Db,
  entries: readonly SpendLedgerEntry[],
  options: { readonly now?: () => Date } = {},
): Promise<SpendImportResult> {
  const now = options.now ?? (() => new Date());
  const rows = entries.map((entry) => spendRowFromEntry(entry, 'file-import'));
  return await guarded('imported', () =>
    db.transaction(async (tx) => {
      await lock(tx);
      const exhausted = new Set(
        (
          await tx
            .select({ provider: triageSpend.provider, source: triageSpend.source })
            .from(triageSpend)
            .where(eq(triageSpend.kind, 'exhausted'))
        ).map((row) => `${String(row.provider)}:${String(row.source)}`),
      );
      const toInsert: SpendInsert[] = [];
      let skipped = 0;
      for (const row of rows) {
        if (row.kind === 'exhausted') {
          const key = `${String(row.provider)}:${String(row.source)}`;
          if (exhausted.has(key)) {
            skipped += 1;
            continue;
          }
          exhausted.add(key);
        }
        toInsert.push(row);
      }
      let inserted = 0;
      // Postgres takes at most 65,535 parameters per statement; 15 columns a row.
      for (let start = 0; start < toInsert.length; start += 1000) {
        const written = await tx
          .insert(triageSpend)
          .values(toInsert.slice(start, start + 1000))
          .onConflictDoNothing()
          .returning({ id: triageSpend.id });
        inserted += written.length;
      }
      skipped += toInsert.length - inserted;
      await tx.insert(triageSpend).values({ kind: 'seed', at: now(), origin: 'file-import' });
      return { inserted, skipped, totals: totalsByProvider(await readRows(tx)) };
    }),
  );
}
