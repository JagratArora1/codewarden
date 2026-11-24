import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import type { Sql } from 'postgres';

/** `packages/db/migrations/`, resolved the same way from `src/` and from `dist/`. */
export const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

const MIGRATION_FILE = /^(\d{4})_[a-z0-9_]+\.sql$/u;
/** Serialises concurrent migrators (two workers starting at once) on one database. */
const MIGRATION_LOCK_KEY = 7_262_646_577;

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

export interface Migration {
  readonly name: string;
  readonly sql: string;
  /** sha256 of the file with line endings normalised, so a checkout's CRLF doesn't count as a change. */
  readonly checksum: string;
}

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly alreadyApplied: readonly string[];
}

/** The `NNNN_name.sql` files in order. Other names and duplicate numbers are refused. */
export async function readMigrations(dir: URL = MIGRATIONS_DIR): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort();
  const numbers = new Set<string>();
  for (const name of names) {
    const number = MIGRATION_FILE.exec(name)?.[1];
    if (number === undefined) throw new MigrationError(`unexpected migration file name ${name}`);
    if (numbers.has(number)) throw new MigrationError(`two migrations are numbered ${number}`);
    numbers.add(number);
  }
  return Promise.all(
    names.map(async (name) => {
      const sql = (await readFile(new URL(name, dir), 'utf8')).replace(/\r\n/gu, '\n');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

/**
 * Applies pending migrations in one transaction under an advisory lock, recording each with its
 * checksum in `codewarden_migrations`. Refuses an applied migration whose file changed, and a
 * database holding a migration this build doesn't have (an older build against a newer schema).
 */
export async function migrate(
  sql: Sql,
  migrations?: readonly Migration[],
): Promise<MigrationResult> {
  const files = migrations ?? (await readMigrations());
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY}::bigint)`;
    await tx`
      CREATE TABLE IF NOT EXISTS codewarden_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`;
    const rows = await tx<{ name: string; checksum: string }[]>`
      SELECT name, checksum FROM codewarden_migrations`;
    const recorded = new Map(rows.map((row) => [row.name, row.checksum]));
    for (const name of recorded.keys()) {
      if (!files.some((file) => file.name === name)) {
        throw new MigrationError(`the database has migration ${name}, which this build lacks`);
      }
    }
    const applied: string[] = [];
    const alreadyApplied: string[] = [];
    for (const file of files) {
      const checksum = recorded.get(file.name);
      if (checksum !== undefined) {
        if (checksum !== file.checksum) {
          throw new MigrationError(`migration ${file.name} changed after it was applied`);
        }
        alreadyApplied.push(file.name);
        continue;
      }
      await tx.unsafe(file.sql);
      await tx`INSERT INTO codewarden_migrations (name, checksum) VALUES (${file.name}, ${file.checksum})`;
      applied.push(file.name);
    }
    return { applied, alreadyApplied };
  });
}
