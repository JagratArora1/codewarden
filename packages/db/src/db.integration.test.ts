import { randomBytes } from 'node:crypto';
import { getTableConfig } from 'drizzle-orm/pg-core';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from './client.js';
import { migrate, readMigrations } from './migrate.js';
import { TABLES, auditLog } from './schema.js';
import { createPgFeedbackStore, recentReviewTargets } from './feedback.js';
import { createPgAuditSink, createPgDeliveryStore, pruneDeliveries } from './stores.js';
import { createPgReviewLimiter, createPgUsageStore } from './usage.js';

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
    expect(first.applied).toEqual([
      '0001_initial.sql',
      '0002_finding_feedback.sql',
      '0003_triage_spend.sql',
    ]);
    const second = await migrate(database.sql);
    expect(second).toEqual({
      applied: [],
      alreadyApplied: ['0001_initial.sql', '0002_finding_feedback.sql', '0003_triage_spend.sql'],
    });
  });

  it('refuses a migration file changed after it was applied', async () => {
    // Every applied migration is passed, so only the edited first one differs (an incomplete
    // list fails earlier, on a migration the database has but the list lacks).
    const [initial, ...rest] = await readMigrations();
    if (initial === undefined) throw new Error('no migrations');
    const changed = { ...initial, sql: `${initial.sql}\n-- edited`, checksum: '0'.repeat(64) };
    await expect(migrate(database.sql, [changed, ...rest])).rejects.toThrow(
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

  it('tracks daily spend per installation in the usage ledger', async () => {
    const usage = createPgUsageStore(database.db, { dailyBudgetUsd: 5 });
    const ref = {
      githubInstallationId: 777,
      accountLogin: 'someone',
      accountType: 'User' as const,
    };
    expect(await usage.budget(ref)).toEqual({ dailyBudgetUsd: 5, spentTodayUsd: 0 });
    const entry = {
      model: 'claude-opus-5-5',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      costUsd: 1.25,
    };
    await usage.record(ref, entry);
    await usage.record(ref, { ...entry, costUsd: 0.5 });
    expect(await usage.budget(ref)).toEqual({ dailyBudgetUsd: 5, spentTodayUsd: 1.75 });
    // Spend from yesterday (UTC) doesn't count today.
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    expect((await usage.budget(ref, tomorrow)).spentTodayUsd).toBe(0);
    // An installation's own budget overrides the default.
    await database.sql`UPDATE installations SET daily_budget_usd = 2 WHERE github_installation_id = 777`;
    expect((await usage.budget(ref)).dailyBudgetUsd).toBe(2);
  });

  it('limits reviews started per installation per hour, from the audit log', async () => {
    const limiter = createPgReviewLimiter(database.db, { reviewsPerHour: 2 });
    const audit = createPgAuditSink(database.db);
    const started = (installationId: number, result: string) =>
      audit.record({
        actor: 'github',
        action: 'review.requested',
        installationId,
        details: { result },
      });
    expect(await limiter.allow(888)).toBe(true);
    await started(888, 'started');
    await started(888, 'already-started');
    expect(await limiter.allow(888)).toBe(true);
    await started(888, 'started');
    expect(await limiter.allow(888)).toBe(false);
    expect(await limiter.allow(889)).toBe(true);
    const later = createPgReviewLimiter(
      database.db,
      { reviewsPerHour: 2 },
      () => new Date(Date.now() + 61 * 60 * 1000),
    );
    expect(await later.allow(888)).toBe(true);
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

  it('records reply feedback once per comment and exports it once', async () => {
    const store = createPgFeedbackStore(database.db);
    const entry = {
      findingKey: 'a'.repeat(32),
      githubRepoId: 11,
      repoFullName: 'octo/app',
      prNumber: 3,
      commitSha: 'b'.repeat(40),
      githubUserId: 42,
      signal: 'fp',
      reason: 'the input is a constant',
      source: 'reply',
      githubCommentId: 9001,
      tool: 'semgrep',
      ruleId: 'codewarden.sqli',
      triageModel: null,
    } as const;
    expect(await store.record(entry)).toBe('recorded');
    expect(await store.record(entry)).toBe('duplicate');
    expect(await store.record({ ...entry, source: 'reaction', signal: 'down', reason: null })).toBe(
      'recorded',
    );
    expect(await store.listUnexported('reaction')).toHaveLength(1);
    const pending = await store.listUnexported('reply');
    expect(pending.map((row) => row.githubCommentId)).toEqual([9001]);
    await store.markExported(
      pending.map((row) => row.id),
      new Date(),
    );
    expect(await store.listUnexported('reply')).toEqual([]);
  });

  it('lists recently reviewed PRs from the audit log, newest first', async () => {
    const sink = createPgAuditSink(database.db);
    const since = new Date(Date.now() - 60_000);
    for (const target of ['octo/app#1', 'octo/app#2', 'octo/app#1']) {
      await sink.record({
        actor: 'codewarden',
        action: 'review.posted',
        installationId: 5,
        target,
        details: {},
      });
    }
    await sink.record({
      actor: 'github',
      action: 'review.requested',
      target: 'octo/app#3',
      details: {},
    });
    expect(await recentReviewTargets(database.db, since)).toEqual([
      { installationId: 5, target: 'octo/app#1' },
      { installationId: 5, target: 'octo/app#2' },
    ]);
  });
});
