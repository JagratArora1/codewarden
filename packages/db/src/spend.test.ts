import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  computeTotals,
  createFileSpendLedger,
  readSpendLedgerEntries,
  SpendLedgerError,
  type SpendLedgerEntry,
} from '@codewarden/core';
import type { triageSpend } from './schema.js';
import {
  entriesFromRows,
  spendEntryFromRow,
  spendRowFromEntry,
  totalsByProvider,
} from './spend.js';

type SpendRow = typeof triageSpend.$inferSelect;
type SpendInsert = typeof triageSpend.$inferInsert;

/** What Postgres would hand back for an inserted row. */
const asRow = (insert: SpendInsert, id: number): SpendRow => ({
  id,
  kind: insert.kind,
  entryId: insert.entryId ?? null,
  at: insert.at,
  provider: insert.provider ?? null,
  source: insert.source ?? null,
  model: insert.model ?? null,
  usd: insert.usd ?? null,
  inputTokens: insert.inputTokens ?? null,
  cacheReadTokens: insert.cacheReadTokens ?? null,
  cacheWriteTokens: insert.cacheWriteTokens ?? null,
  outputTokens: insert.outputTokens ?? null,
  limitUsd: insert.limitUsd ?? null,
  origin: insert.origin,
  recordedAt: new Date('2026-11-28T00:00:00.000Z'),
});

const ID = '6f1c2f9e-3b0a-4c5d-8e7f-0123456789ab';
const AT = '2026-11-27T10:00:00.000Z';
const entries: SpendLedgerEntry[] = [
  {
    v: 1,
    type: 'reserve',
    id: ID,
    at: AT,
    provider: 'openai',
    source: 'worker',
    model: 'gpt-6-luna',
    usd: 0.0104,
  },
  {
    v: 1,
    type: 'settle',
    id: ID,
    at: AT,
    model: 'gpt-6-luna',
    usd: 0.000397,
    inputTokens: 1200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 500,
  },
  { v: 1, type: 'release', id: ID, at: AT },
  { v: 1, type: 'exhausted', at: AT, provider: 'openai', source: 'eval', limitUsd: 1 },
];

describe('spend rows and ledger entries', () => {
  it('round-trips every entry kind through a row', () => {
    for (const [index, entry] of entries.entries()) {
      const row = asRow(spendRowFromEntry(entry, 'file-import'), index + 1);
      expect(spendEntryFromRow(row)).toEqual(entry);
    }
  });

  it('treats seed rows as markers, not entries', () => {
    const seed = asRow({ kind: 'seed', at: new Date(AT), origin: 'file-import' }, 1);
    expect(spendEntryFromRow(seed)).toBeUndefined();
    expect(entriesFromRows([seed])).toEqual({ seeded: true, entries: [] });
    expect(entriesFromRows([]).seeded).toBe(false);
  });

  it('refuses a row the file ledger would reject, and never builds an invalid one', () => {
    const [reserve, settle] = entries;
    if (reserve === undefined || settle?.type !== 'settle') throw new Error('no entry');
    const broken = { ...asRow(spendRowFromEntry(reserve, 'postgres'), 7), provider: null };
    expect(() => spendEntryFromRow(broken)).toThrow(SpendLedgerError);
    expect(() => spendEntryFromRow(broken)).toThrow('row 7 of the Postgres spend ledger');
    expect(() =>
      spendRowFromEntry({ ...settle, usd: Number.POSITIVE_INFINITY }, 'postgres'),
    ).toThrow('refused to write an invalid ledger entry');
  });
});

describe('totals from rows', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codewarden-pg-ledger-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('match the file ledger exactly for the same entries', async () => {
    const path = join(dir, 'spend-ledger.jsonl');
    const file = createFileSpendLedger({ path });
    const request = {
      provider: 'openai',
      model: 'gpt-6-luna',
      source: 'cli',
      limitUsd: 1,
    } as const;
    const a = await file.reserve({ ...request, usd: 0.0104 });
    const b = await file.reserve({ ...request, usd: 0.0104 });
    const c = await file.reserve({ ...request, usd: 0.0104 });
    if (!a.ok || !b.ok || !c.ok) throw new Error('reservations failed');
    await file.settle(a.id, {
      model: 'gpt-6-luna',
      usd: 0.000397,
      inputTokens: 1200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
    });
    await file.release(b.id);
    await file.reserve({ ...request, usd: 2 });
    await file.reserve({ ...request, provider: 'anthropic', usd: 0.5 });

    const fromFile = await readSpendLedgerEntries(path);
    const rows = fromFile.map((entry, index) =>
      asRow(spendRowFromEntry(entry, 'file-import'), index + 1),
    );
    expect(totalsByProvider(rows)).toEqual({
      openai: await file.totals('openai'),
      anthropic: await file.totals('anthropic'),
    });
    expect(totalsByProvider(rows).openai).toEqual(computeTotals(fromFile, 'openai'));
    expect(totalsByProvider(rows).openai.exhaustedSources).toEqual(['cli']);
  });

  it('reads a missing ledger file as no entries', async () => {
    expect(await readSpendLedgerEntries(join(dir, 'missing', 'spend-ledger.jsonl'))).toEqual([]);
  });
});
