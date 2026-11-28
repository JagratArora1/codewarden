import {
  bigint,
  boolean,
  doublePrecision,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { SPEND_SOURCES, TRIAGE_PROVIDERS } from '@codewarden/core';

/**
 * Typed table definitions for queries. The schema itself is created by the SQL files in
 * `migrations/` (D49); `schema.test.ts` checks that both list the same tables and columns, and
 * the integration test checks them against a migrated database.
 *
 * GitHub IDs use `mode: 'number'`: they are below 2^53 (the webhook parser enforces it). Money uses
 * `mode: 'number'` too; amounts are small and stored with 6 decimals.
 */
const id = () => bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity();
const githubId = (name: string) => bigint(name, { mode: 'number' });
const tokens = (name: string) => bigint(name, { mode: 'number' }).notNull().default(0);
const usd = (name: string) => numeric(name, { precision: 12, scale: 6, mode: 'number' });
const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const installations = pgTable('installations', {
  id: id(),
  githubInstallationId: githubId('github_installation_id').notNull().unique(),
  accountLogin: text('account_login').notNull(),
  accountType: text('account_type', { enum: ['User', 'Organization'] }).notNull(),
  suspendedAt: at('suspended_at'),
  dailyBudgetUsd: numeric('daily_budget_usd', { precision: 10, scale: 4, mode: 'number' }),
  reviewsPerHour: integer('reviews_per_hour'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const repositories = pgTable('repositories', {
  id: id(),
  installationId: bigint('installation_id', { mode: 'number' })
    .notNull()
    .references(() => installations.id, { onDelete: 'cascade' }),
  githubRepoId: githubId('github_repo_id').notNull().unique(),
  fullName: text('full_name').notNull(),
  private: boolean('private').notNull(),
  enabled: boolean('enabled').notNull().default(true),
});

export const REVIEW_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;

export const reviews = pgTable('reviews', {
  id: id(),
  repositoryId: bigint('repository_id', { mode: 'number' })
    .notNull()
    .references(() => repositories.id, { onDelete: 'cascade' }),
  prNumber: integer('pr_number').notNull(),
  headSha: text('head_sha').notNull(),
  baseSha: text('base_sha').notNull(),
  workflowId: text('workflow_id').notNull().unique(),
  status: text('status', { enum: REVIEW_STATUSES }).notNull().default('queued'),
  checkRunId: githubId('check_run_id'),
  triageModel: text('triage_model'),
  effort: text('effort'),
  promptVersion: text('prompt_version'),
  tokensIn: tokens('tokens_in'),
  tokensOut: tokens('tokens_out'),
  cacheReadTokens: tokens('cache_read_tokens'),
  cacheWriteTokens: tokens('cache_write_tokens'),
  costUsd: usd('cost_usd').notNull().default(0),
  latencyMs: integer('latency_ms'),
  error: text('error'),
  startedAt: at('started_at').notNull().defaultNow(),
  finishedAt: at('finished_at'),
});

export const findings = pgTable(
  'findings',
  {
    id: id(),
    reviewId: bigint('review_id', { mode: 'number' })
      .notNull()
      .references(() => reviews.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    tool: text('tool').notNull(),
    ruleId: text('rule_id').notNull(),
    path: text('path').notNull(),
    startLine: integer('start_line').notNull(),
    endLine: integer('end_line').notNull(),
    scannerSeverity: text('scanner_severity').notNull(),
    verdict: text('verdict'),
    severity: text('severity'),
    exploitability: text('exploitability'),
    confidence: text('confidence'),
    reasoning: text('reasoning'),
    fixPatch: text('fix_patch'),
    commentId: githubId('comment_id'),
    model: text('model'),
    costUsd: usd('cost_usd').notNull().default(0),
  },
  (table) => [unique().on(table.reviewId, table.fingerprint)],
);

export const feedback = pgTable('feedback', {
  id: id(),
  findingId: bigint('finding_id', { mode: 'number' })
    .notNull()
    .references(() => findings.id, { onDelete: 'cascade' }),
  githubUserId: githubId('github_user_id').notNull(),
  signal: text('signal', { enum: ['up', 'down', 'fp', 'tp'] }).notNull(),
  note: text('note'),
  source: text('source', { enum: ['reaction', 'reply'] }).notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  exportedAt: at('exported_at'),
});

export const FEEDBACK_SIGNALS = ['fp', 'tp', 'up', 'down'] as const;
export const FEEDBACK_SOURCES = ['reply', 'reaction'] as const;

/**
 * Reviewer feedback on a codewarden PR comment (task 7.1, migration 0002), keyed on the finding ID
 * from the comment's marker. The user is stored by numeric GitHub ID, never by login.
 */
export const findingFeedback = pgTable(
  'finding_feedback',
  {
    id: id(),
    findingKey: text('finding_key').notNull(),
    githubRepoId: githubId('github_repo_id').notNull(),
    repoFullName: text('repo_full_name').notNull(),
    prNumber: integer('pr_number').notNull(),
    commitSha: text('commit_sha').notNull(),
    githubUserId: githubId('github_user_id').notNull(),
    signal: text('signal', { enum: FEEDBACK_SIGNALS }).notNull(),
    reason: text('reason'),
    source: text('source', { enum: FEEDBACK_SOURCES }).notNull(),
    githubCommentId: githubId('github_comment_id').notNull(),
    tool: text('tool'),
    ruleId: text('rule_id'),
    triageModel: text('triage_model'),
    createdAt: at('created_at').notNull().defaultNow(),
    exportedAt: at('exported_at'),
  },
  (table) => [unique().on(table.source, table.githubCommentId)],
);

export const usageLedger = pgTable('usage_ledger', {
  id: id(),
  installationId: bigint('installation_id', { mode: 'number' })
    .notNull()
    .references(() => installations.id, { onDelete: 'cascade' }),
  reviewId: bigint('review_id', { mode: 'number' }).references(() => reviews.id, {
    onDelete: 'set null',
  }),
  model: text('model').notNull(),
  inputTokens: tokens('input_tokens'),
  outputTokens: tokens('output_tokens'),
  cacheReadTokens: tokens('cache_read_tokens'),
  cacheWriteTokens: tokens('cache_write_tokens'),
  costUsd: usd('cost_usd').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const webhookDeliveries = pgTable('webhook_deliveries', {
  deliveryId: text('delivery_id').primaryKey(),
  receivedAt: at('received_at').notNull().defaultNow(),
});

export type AuditDetails = Readonly<Record<string, string | number | boolean | null>>;

export const auditLog = pgTable('audit_log', {
  id: id(),
  at: at('at').notNull().defaultNow(),
  actor: text('actor').notNull(),
  installationId: githubId('installation_id'),
  action: text('action').notNull(),
  target: text('target'),
  details: jsonb('details').$type<AuditDetails>().notNull().default({}),
  requestId: text('request_id'),
});

export const SPEND_KINDS = ['seed', 'reserve', 'settle', 'release', 'exhausted'] as const;
export const SPEND_ORIGINS = ['postgres', 'file-import'] as const;

/**
 * The lifetime spend ledger (migration 0003, D77): the file ledger's entries as rows, plus `seed`
 * markers written by the file import. Append-only; amounts are doubles like the JSON file's.
 */
export const triageSpend = pgTable(
  'triage_spend',
  {
    id: id(),
    kind: text('kind', { enum: SPEND_KINDS }).notNull(),
    entryId: uuid('entry_id'),
    at: at('at').notNull(),
    provider: text('provider', { enum: TRIAGE_PROVIDERS }),
    source: text('source', { enum: SPEND_SOURCES }),
    model: text('model'),
    usd: doublePrecision('usd'),
    inputTokens: bigint('input_tokens', { mode: 'number' }),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }),
    cacheWriteTokens: bigint('cache_write_tokens', { mode: 'number' }),
    outputTokens: bigint('output_tokens', { mode: 'number' }),
    limitUsd: doublePrecision('limit_usd'),
    origin: text('origin', { enum: SPEND_ORIGINS }).notNull(),
    recordedAt: at('recorded_at').notNull().defaultNow(),
  },
  (table) => [unique().on(table.kind, table.entryId)],
);

export const TABLES = {
  installations,
  repositories,
  reviews,
  findings,
  feedback,
  findingFeedback,
  usageLedger,
  webhookDeliveries,
  auditLog,
  triageSpend,
} as const;
