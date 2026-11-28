import { stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  loadCoreConfig,
  readSpendLedgerEntries,
  SpendLedgerError,
  TRIAGE_PROVIDERS,
} from '@codewarden/core';
import { createDatabase, loadDatabaseConfig } from './client.js';
import { importFileSpendLedger } from './spend.js';

/**
 * `npm run ledger:import-file [-- --file <path>]`: seeds the Postgres spend ledger (`DATABASE_URL`,
 * read from `.env`) with the file ledger's entries (`CODEWARDEN_SPEND_LEDGER`, default
 * `~/.codewarden/spend-ledger.jsonl`), so the hosted mode's lifetime cap continues from what this
 * machine already spent. Safe to run again: entries already imported are skipped. A missing file
 * seeds at zero. Prints counts and US$ totals only: never the connection URL or the file's lines.
 */
const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const errorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;

const usd = (amount: number): string => `US$${amount.toFixed(4)}`;

let path: string;
try {
  const { values } = parseArgs({ options: { file: { type: 'string' } }, strict: true });
  path = values.file ?? loadCoreConfig().lifetime.ledgerPath;
} catch (error) {
  print(
    `codewarden ledger:import-file: ${error instanceof Error ? error.message : 'invalid arguments'}`,
  );
  process.exit(1);
}

const database = createDatabase(loadDatabaseConfig().url, { maxConnections: 1 });
try {
  const exists = await stat(path).then(
    () => true,
    () => false,
  );
  const entries = await readSpendLedgerEntries(path);
  print(
    exists
      ? `Read ${String(entries.length)} entries from the spend ledger file.`
      : 'No spend ledger file was found: there is nothing to import.',
  );
  const result = await importFileSpendLedger(database.db, entries);
  print(
    `Imported ${String(result.inserted)} entries; ${String(result.skipped)} were already there. ` +
      'The Postgres ledger is seeded.',
  );
  for (const provider of TRIAGE_PROVIDERS) {
    const totals = result.totals[provider];
    print(
      `${provider}: ${usd(totals.committedUsd)} committed (${usd(totals.settledUsd)} settled, ` +
        `${String(totals.openReservations)} open reservations).`,
    );
  }
} catch (error) {
  const code = errorCode(error instanceof SpendLedgerError ? error.cause : error);
  const reason =
    error instanceof SpendLedgerError
      ? error.message
      : error instanceof Error
        ? error.name
        : 'unknown error';
  print(
    `codewarden ledger:import-file failed: ${reason}${code === undefined ? '' : ` (${code})`}` +
      (code === '42P01' ? '. Run npm run db:migrate first.' : ''),
  );
  process.exitCode = 1;
} finally {
  await database.close();
}
