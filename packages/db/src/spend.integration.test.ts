import { randomBytes } from 'node:crypto';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SpendLedgerError, type ReserveRequest, type SpendLedgerEntry } from '@codewarden/core';
import { createDatabase, type Database } from './client.js';
import { migrate } from './migrate.js';
import { createPgSpendLedger, importFileSpendLedger, NOT_SEEDED_MESSAGE } from './spend.js';

/**
 * Runs only with DATABASE_URL set (for example the docker-compose Postgres). Each run creates a
 * throwaway database and drops it afterwards, so existing data is never touched. The tests share
 * one database and run in order: unseeded, seeded by an import, then spending.
 */
const adminUrl = process.env.DATABASE_URL ?? '';

const request = (usd: number, overrides: Partial<ReserveRequest> = {}): ReserveRequest => ({
  provider: 'openai',
  model: 'gpt-6-luna',
  source: 'worker',
  usd,
  limitUsd: 1,
  ...overrides,
});

const AT = '2026-11-27T10:00:00.000Z';
const PC_ID = '6f1c2f9e-3b0a-4c5d-8e7f-0123456789ab';
const PC_OPEN_ID = '7a2d3e4f-5b6c-4d7e-9f80-123456789abc';
/** What the PC spent: one call settled at 0.5, one reservation left open at 0.125. */
const fileEntries: SpendLedgerEntry[] = [
  {
    v: 1,
    type: 'reserve',
    id: PC_ID,
    at: AT,
    provider: 'openai',
    source: 'eval',
    model: 'gpt-6-luna',
    usd: 0.75,
  },
  {
    v: 1,
    type: 'settle',
    id: PC_ID,
    at: AT,
    model: 'gpt-6-luna',
    usd: 0.5,
    inputTokens: 10,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 5,
  },
  {
    v: 1,
    type: 'reserve',
    id: PC_OPEN_ID,
    at: AT,
    provider: 'openai',
    source: 'cli',
    model: 'gpt-6-luna',
    usd: 0.125,
  },
  { v: 1, type: 'exhausted', at: AT, provider: 'openai', source: 'eval', limitUsd: 1 },
];

describe.skipIf(adminUrl === '')('Postgres spend ledger (integration)', { timeout: 30_000 }, () => {
  const name = `codewarden_test_${randomBytes(6).toString('hex')}`;
  let admin: Sql;
  let database: Database;

  beforeAll(async () => {
    admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    database = createDatabase(url.toString(), { maxConnections: 4 });
    await migrate(database.sql);
  }, 30_000);

  afterAll(async () => {
    await database.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }, 30_000);

  it('refuses to spend or report totals until the file ledger is imported', async () => {
    const ledger = createPgSpendLedger(database.db);
    await expect(ledger.reserve(request(0.01))).rejects.toThrow(NOT_SEEDED_MESSAGE);
    await expect(ledger.totals('openai')).rejects.toBeInstanceOf(SpendLedgerError);
  });

  it('imports the file ledger once, however often it runs', async () => {
    const first = await importFileSpendLedger(database.db, fileEntries);
    expect(first.inserted).toBe(4);
    expect(first.skipped).toBe(0);
    expect(first.totals.openai).toEqual({
      committedUsd: 0.625,
      settledUsd: 0.5,
      openReservations: 1,
      exhaustedSources: ['eval'],
    });
    const again = await importFileSpendLedger(database.db, fileEntries);
    expect(again.inserted).toBe(0);
    expect(again.skipped).toBe(4);
    expect(again.totals).toEqual(first.totals);
    expect(await createPgSpendLedger(database.db).totals('openai')).toEqual(first.totals.openai);
  });

  it('reserves within the cap, settles, releases, and refuses past it', async () => {
    const ledger = createPgSpendLedger(database.db);
    const a = await ledger.reserve(request(0.125));
    const b = await ledger.reserve(request(0.125));
    if (!a.ok || !b.ok) throw new Error('reservations failed');
    expect(a.totals.committedUsd).toBe(0.625);
    await ledger.settle(a.id, {
      model: 'gpt-6-luna',
      usd: 0.0625,
      inputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 5,
    });
    await ledger.release(b.id);
    expect(await ledger.totals('openai')).toMatchObject({
      committedUsd: 0.6875,
      settledUsd: 0.5625,
      openReservations: 1,
    });
    // 0.3125 is left: this fits exactly, the next call doesn't.
    expect((await ledger.reserve(request(0.3125))).ok).toBe(true);
    expect(await ledger.reserve(request(1e-9))).toMatchObject({ ok: false, firstForSource: true });
    expect(await ledger.reserve(request(1e-9))).toMatchObject({ ok: false, firstForSource: false });
    expect((await ledger.totals('openai')).exhaustedSources).toEqual(['worker', 'eval']);
    // Claude spend is counted separately.
    expect((await ledger.reserve(request(0.5, { provider: 'anthropic' }))).ok).toBe(true);
    await expect(
      ledger.settle(a.id, {
        model: 'gpt-6-luna',
        usd: Number.POSITIVE_INFINITY,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      }),
    ).rejects.toBeInstanceOf(SpendLedgerError);
  });

  it('lets only one of two concurrent runs take the last slice of the budget', async () => {
    // Room for one 0.3 call above what is committed, not for two.
    const committed = (await createPgSpendLedger(database.db).totals('openai')).committedUsd;
    const limit = { limitUsd: committed + 0.4 };
    const results = await Promise.all([
      createPgSpendLedger(database.db).reserve(request(0.3, limit)),
      createPgSpendLedger(database.db).reserve(request(0.3, limit)),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it('keeps triage_spend append-only, even for the owner, and codewarden_app insert-only', async () => {
    await expect(database.sql`UPDATE triage_spend SET model = 'x'`).rejects.toThrow(
      'triage_spend is append-only',
    );
    await expect(database.sql`DELETE FROM triage_spend`).rejects.toThrow(
      'triage_spend is append-only',
    );
    await expect(database.sql`TRUNCATE triage_spend`).rejects.toThrow(
      'triage_spend is append-only',
    );
    const privileges = await database.sql<{ privilege: string; granted: boolean }[]>`
      SELECT p AS privilege, has_table_privilege('codewarden_app', 'triage_spend', p) AS granted
      FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`;
    expect(Object.fromEntries(privileges.map((row) => [row.privilege, row.granted]))).toEqual({
      SELECT: true,
      INSERT: true,
      UPDATE: false,
      DELETE: false,
      TRUNCATE: false,
    });
  });
});
