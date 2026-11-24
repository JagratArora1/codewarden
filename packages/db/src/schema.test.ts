import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { readMigrations } from './migrate.js';
import { TABLES } from './schema.js';

/** Table name → column names, read from the CREATE TABLE statements of the migrations. */
async function columnsInMigrations(): Promise<Map<string, string[]>> {
  const tables = new Map<string, string[]>();
  for (const migration of await readMigrations()) {
    for (const match of migration.sql.matchAll(/^CREATE TABLE (\w+) \(\n([\s\S]*?)\n\);/gmu)) {
      const [, name = '', body = ''] = match;
      const columns = body
        .split('\n')
        .map((line) => /^ {2}([a-z_]+) /u.exec(line)?.[1])
        .filter((column): column is string => column !== undefined && column !== 'UNIQUE');
      tables.set(name, columns);
    }
  }
  return tables;
}

describe('the Drizzle schema and the SQL migrations', () => {
  it('define the same tables with the same columns', async () => {
    const fromSql = await columnsInMigrations();
    const fromDrizzle = new Map(
      Object.values(TABLES).map((table) => {
        const config = getTableConfig(table);
        return [config.name, config.columns.map((column) => column.name)];
      }),
    );
    expect([...fromDrizzle.keys()].sort()).toEqual([...fromSql.keys()].sort());
    for (const [name, columns] of fromSql) {
      expect(fromDrizzle.get(name)?.sort(), name).toEqual([...columns].sort());
    }
  });
});

describe('readMigrations', () => {
  it('lists the migrations in order with stable checksums', async () => {
    const migrations = await readMigrations();
    expect(migrations.map((migration) => migration.name)[0]).toBe('0001_initial.sql');
    expect(migrations[0]?.checksum).toMatch(/^[0-9a-f]{64}$/u);
    expect((await readMigrations())[0]?.checksum).toBe(migrations[0]?.checksum);
  });

  it('ignores line endings when checksumming', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codewarden-migrations-'));
    writeFileSync(join(dir, '0001_a.sql'), 'SELECT 1;\r\nSELECT 2;\r\n');
    const crlf = await readMigrations(pathToFileURL(`${dir}/`));
    writeFileSync(join(dir, '0001_a.sql'), 'SELECT 1;\nSELECT 2;\n');
    const lf = await readMigrations(pathToFileURL(`${dir}/`));
    expect(crlf[0]?.checksum).toBe(lf[0]?.checksum);
  });

  it('refuses badly named and duplicate-numbered files', async () => {
    const bad = mkdtempSync(join(tmpdir(), 'codewarden-migrations-'));
    writeFileSync(join(bad, 'init.sql'), 'SELECT 1;');
    await expect(readMigrations(pathToFileURL(`${bad}/`))).rejects.toThrow(
      'unexpected migration file name init.sql',
    );
    const duplicate = mkdtempSync(join(tmpdir(), 'codewarden-migrations-'));
    writeFileSync(join(duplicate, '0001_a.sql'), 'SELECT 1;');
    writeFileSync(join(duplicate, '0001_b.sql'), 'SELECT 1;');
    await expect(readMigrations(pathToFileURL(`${duplicate}/`))).rejects.toThrow(
      'two migrations are numbered 0001',
    );
  });
});
