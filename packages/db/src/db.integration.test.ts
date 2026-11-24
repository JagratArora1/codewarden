import { randomBytes } from 'node:crypto';
import { getTableConfig } from 'drizzle-orm/pg-core';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from './client.js';
import { migrate, readMigrations } from './migrate.js';
import { TABLES, auditLog } from './schema.js';
import { createPgAuditSink, createPgDeliveryStore, pruneDeliveries } from './stores.js';

/**
 * Runs only with DATABASE_URL set (for example the docker-compose Postgres). Every run creates a
 * throwaway database and drops it afterwards, so existing data is never touched.
 */
const adminUrl = process.env.DATABASE_URL ?? '';

describe.skipIf(adminUrl === '')('Postgres (integration)', { timeout: 30_000 }, () => {
  const name = `codewarden_test_${randomBytes(6).toString('hex')}`;
  let admin: Sql;
  let database: Database;

  beforeAll(async () => {
    admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    database = createDatabase(url.toString(), { maxConnections: 2 });
  }, 30_000);

  afterAll(async () => {
    await database.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }, 30_000);

  it('applies the migrations once', async () => {
    const first = await migrate(database.sql);
    expect(first.applied).toEqual(['0001_initial.sql']);
    const second = await migrate(database.sql);
    expect(second).toEqual({ applied: [], alreadyApplied: ['0001_initial.sql'] });
  });

  it('refuses a migration file changed after it was applied', async () => {
    const [initial] = await readMigrations();
    if (initial === undefined) throw new Error('no migrations');
    const changed = { ...initial, sql: `${initial.sql}\n-- edited`, checksum: '0'.repeat(64) };
    await expect(migrate(database.sql, [changed])).rejects.toThrow(
      'migration 0001_initial.sql changed after it was applied',
    );
  });

  it('matches the Drizzle schema column for column, including nullability', async () => {
    const rows = await database.sql<
      { table_name: string; column_name: string; is_nullable: string }[]
    >`
      SELECT table_name, column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name <> 'codewarden_migrations'`;
    const actual = rows.map((row) => `${row.table_name}.${row.column_name}:${row.is_nullable}`);
    const expected = Object.values(TABLES).flatMap((table) => {
      const config = getTableConfig(table);
      return config.columns.map(
        (column) => `${config.name}.${column.name}:${column.notNull ? 'NO' : 'YES'}`,
      );
    });
    expect(actual.sort()).toEqual(expected.sort());
  });

  it('keeps audit_log append-only, even for the owner', async () => {
    await createPgAuditSink(database.db).record({
      actor: 'github',
      action: 'review.requested',
      installationId: 99,
      target: 'owner/repo#7',
      requestId: 'delivery-1',
      details: { workflowId: 'review:1:7:abc', fromFork: false, result: 'started' },
    });
    const [row] = await database.db.select().from(auditLog);
    expect(row).toMatchObject({
      actor: 'github',
      installationId: 99,
      details: { fromFork: false },
    });
    await expect(database.sql`UPDATE audit_log SET actor = 'x'`).rejects.toThrow(
      'audit_log is append-only',
    );
    await expect(database.sql`DELETE FROM audit_log`).rejects.toThrow('audit_log is append-only');
    await expect(database.sql`TRUNCATE audit_log`).rejects.toThrow('audit_log is append-only');
  });

  it('gives codewarden_app inserts and reads on audit_log, and no updates or deletes', async () => {
    const privileges = await database.sql<{ privilege: string; granted: boolean }[]>`
      SELECT p AS privilege, has_table_privilege('codewarden_app', 'audit_log', p) AS granted
      FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`;
    expect(Object.fromEntries(privileges.map((row) => [row.privilege, row.granted]))).toEqual({
      SELECT: true,
      INSERT: true,
      UPDATE: false,
      DELETE: false,
      TRUNCATE: false,
    });
  });

  it('lets codewarden_app insert into identity tables without sequence grants', async (context) => {
    const [me] = await database.sql<{ superuser: boolean }[]>`
      SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`;
    if (me?.superuser !== true) context.skip();
    // Each transaction ends by throwing, which rolls it back; only the expected error may escape.
    const rollback = 'rolled back on purpose';
    await expect(
      database.sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE codewarden_app`;
        await tx`INSERT INTO installations (github_installation_id, account_login, account_type)
                 VALUES (12345, 'someone', 'User')`;
        await tx`UPDATE installations SET account_login = 'renamed'`;
        await tx`INSERT INTO audit_log (actor, action) VALUES ('codewarden', 'review.requested')`;
        throw new Error(rollback);
      }),
    ).rejects.toThrow(rollback);
    await expect(
      database.sql.begin(async (tx) => {
        await tx`SET LOCAL ROLE codewarden_app`;
        await tx`UPDATE audit_log SET actor = 'x'`;
      }),
    ).rejects.toThrow('permission denied for table audit_log');
  });

  it('dedupes webhook deliveries and prunes old ones', async () => {
    const store = createPgDeliveryStore(database.db);
    expect(await store.claim('delivery-a')).toBe(true);
    expect(await store.claim('delivery-a')).toBe(false);
    await store.release('delivery-a');
    expect(await store.claim('delivery-a')).toBe(true);
    expect(await pruneDeliveries(database.db, new Date(Date.now() + 60_000))).toBe(1);
    expect(await store.claim('delivery-a')).toBe(true);
  });
});
