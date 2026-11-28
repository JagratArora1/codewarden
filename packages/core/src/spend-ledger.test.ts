import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileSpendLedger, SpendLedgerError, type ReserveRequest } from './index.js';

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codewarden-ledger-'));
  path = join(dir, 'spend-ledger.jsonl');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const request = (usd: number, overrides: Partial<ReserveRequest> = {}): ReserveRequest => ({
  provider: 'openai',
  model: 'gpt-6-luna',
  source: 'cli',
  usd,
  limitUsd: 1,
  ...overrides,
});
const settled = (usd: number) => ({
  model: 'gpt-6-luna',
  usd,
  inputTokens: 10,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 5,
});

describe('createFileSpendLedger', () => {
  it('reserves up to the cap exactly and refuses anything past it', async () => {
    const ledger = createFileSpendLedger({ path });
    expect((await ledger.reserve(request(0.5))).ok).toBe(true);
    expect((await ledger.reserve(request(0.25))).ok).toBe(true);
    expect((await ledger.reserve(request(0.25))).ok).toBe(true);
    const refused = await ledger.reserve(request(1e-9));
    expect(refused).toMatchObject({ ok: false, firstForSource: true });
    expect((await ledger.totals('openai')).committedUsd).toBe(1);
  });

  it('settles at the actual cost, releases unbilled calls, and keeps open reservations counted', async () => {
    const ledger = createFileSpendLedger({ path });
    const a = await ledger.reserve(request(0.5));
    const b = await ledger.reserve(request(0.25));
    const c = await ledger.reserve(request(0.125));
    if (!a.ok || !b.ok || !c.ok) throw new Error('reservations failed');
    await ledger.settle(a.id, settled(0.0625));
    await ledger.release(b.id);
    expect(await ledger.totals('openai')).toEqual({
      committedUsd: 0.0625 + 0.125,
      settledUsd: 0.0625,
      openReservations: 1,
      exhaustedSources: [],
    });
  });

  it('records the first refusal once per entry point and keeps providers apart', async () => {
    const ledger = createFileSpendLedger({ path });
    await ledger.reserve(request(1));
    expect(await ledger.reserve(request(0.5))).toMatchObject({ ok: false, firstForSource: true });
    expect(await ledger.reserve(request(0.5))).toMatchObject({ ok: false, firstForSource: false });
    expect(await ledger.reserve(request(0.5, { source: 'worker' }))).toMatchObject({
      ok: false,
      firstForSource: true,
    });
    expect((await ledger.totals('openai')).exhaustedSources).toEqual(['cli', 'worker']);
    // Claude spend is counted separately.
    expect((await ledger.reserve(request(0.5, { provider: 'anthropic' }))).ok).toBe(true);
  });

  it('persists across ledger instances and never lets parallel reservations pass the cap', async () => {
    await createFileSpendLedger({ path }).reserve(request(0.5));
    const results = await Promise.all(
      // Twelve separate instances: they share nothing but the file and its lock.
      Array.from({ length: 12 }, () => createFileSpendLedger({ path }).reserve(request(0.0625))),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(8);
    expect((await createFileSpendLedger({ path }).totals('openai')).committedUsd).toBe(1);
  });

  it('shares the cap with other processes', async () => {
    const script = join(dir, 'child.mjs');
    writeFileSync(
      script,
      [
        "import { pathToFileURL } from 'node:url';",
        'const [, , modulePath, ledgerPath] = process.argv;',
        'const { createFileSpendLedger } = await import(pathToFileURL(modulePath).href);',
        'const ledger = createFileSpendLedger({ path: ledgerPath });',
        "const r = await ledger.reserve({ provider: 'openai', model: 'gpt-6-luna', source: 'eval', usd: 0.6, limitUsd: 1 });",
        'process.stdout.write(String(r.ok));',
      ].join('\n'),
    );
    const modulePath = fileURLToPath(new URL('./spend-ledger.ts', import.meta.url));
    const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
    const run = () =>
      promisify(execFile)(process.execPath, ['--import', 'tsx', script, modulePath, path], {
        cwd: repoRoot,
        timeout: 150_000,
      });
    // Two processes race for room that only one call fits.
    const outputs = await Promise.all([run(), run()]);
    expect(outputs.map((o) => o.stdout).sort()).toEqual(['false', 'true']);
    const totals = await createFileSpendLedger({ path }).totals('openai');
    expect(totals.openReservations).toBe(1);
    expect(totals.committedUsd).toBeLessThanOrEqual(1);
    expect(totals.exhaustedSources).toEqual(['eval']);
  }, 180_000);

  it('fails closed on a corrupt ledger and never writes an invalid entry', async () => {
    writeFileSync(path, 'not json\n');
    const ledger = createFileSpendLedger({ path });
    await expect(ledger.reserve(request(0.1))).rejects.toBeInstanceOf(SpendLedgerError);
    rmSync(path);
    await expect(ledger.reserve(request(Number.NaN))).resolves.toMatchObject({ ok: false });
    const ok = await ledger.reserve(request(0.1));
    if (!ok.ok) throw new Error('reservation failed');
    await expect(ledger.settle(ok.id, settled(Number.POSITIVE_INFINITY))).rejects.toBeInstanceOf(
      SpendLedgerError,
    );
    expect(() => {
      for (const line of readFileSync(path, 'utf8').trim().split('\n')) JSON.parse(line);
    }).not.toThrow();
  });

  it('breaks a stale lock and times out on a live one', async () => {
    const lock = `${path}.lock`;
    writeFileSync(lock, '');
    await expect(
      createFileSpendLedger({ path, lockTimeoutMs: 100 }).reserve(request(0.1)),
    ).rejects.toThrow(/stayed locked/u);
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(lock, hourAgo, hourAgo);
    expect((await createFileSpendLedger({ path }).reserve(request(0.1))).ok).toBe(true);
  });
});
