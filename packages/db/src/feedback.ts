import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import {
  auditLog,
  findingFeedback,
  type FEEDBACK_SIGNALS,
  type FEEDBACK_SOURCES,
} from './schema.js';

/** One reviewer verdict on a codewarden comment, as the worker records it (task 7.1). */
export interface FeedbackEntry {
  /** The finding ID from the comment's `codewarden:finding` marker. */
  readonly findingKey: string;
  readonly githubRepoId: number;
  readonly repoFullName: string;
  readonly prNumber: number;
  /** The commit the commented finding was reported on. */
  readonly commitSha: string;
  /** The numeric GitHub user ID of the reviewer; the login is never stored. */
  readonly githubUserId: number;
  readonly signal: (typeof FEEDBACK_SIGNALS)[number];
  /** Already redacted and capped by the receiver. */
  readonly reason: string | null;
  readonly source: (typeof FEEDBACK_SOURCES)[number];
  /** The reply's comment ID (source `reply`): one row per reply, so retries can't duplicate. */
  readonly githubCommentId: number;
  readonly tool: string | null;
  readonly ruleId: string | null;
  /** The model that triaged the finding, or null when it was posted unreviewed. */
  readonly triageModel: string | null;
}

export interface StoredFeedback extends FeedbackEntry {
  readonly id: number;
  readonly createdAt: Date;
}

/** Postgres store for `finding_feedback` (migration 0002). */
export function createPgFeedbackStore(db: Db) {
  return {
    /** Inserts the entry, or reports `duplicate` when this comment was recorded already. */
    async record(entry: FeedbackEntry): Promise<'recorded' | 'duplicate'> {
      const rows = await db
        .insert(findingFeedback)
        .values(entry)
        .onConflictDoNothing()
        .returning({ id: findingFeedback.id });
      return rows.length === 1 ? 'recorded' : 'duplicate';
    },

    /**
     * Feedback from one source not yet exported to the eval dataset, oldest first
     * (`eval:import-feedback` reads replies; reactions don't become candidates yet).
     */
    async listUnexported(source: FeedbackEntry['source'], limit = 1000): Promise<StoredFeedback[]> {
      const rows = await db
        .select()
        .from(findingFeedback)
        .where(and(isNull(findingFeedback.exportedAt), eq(findingFeedback.source, source)))
        .orderBy(asc(findingFeedback.createdAt), asc(findingFeedback.id))
        .limit(limit);
      return rows.map(({ exportedAt: _exported, ...row }) => row);
    },

    async markExported(ids: readonly number[], at: Date): Promise<void> {
      if (ids.length === 0) return;
      await db
        .update(findingFeedback)
        .set({ exportedAt: at })
        .where(and(inArray(findingFeedback.id, [...ids]), isNull(findingFeedback.exportedAt)));
    },
  };
}

export type FeedbackStore = ReturnType<typeof createPgFeedbackStore>;

/**
 * PRs that got a codewarden review since `since`, most recent first, as the audit log's
 * installation and `owner/repo#N` target of `review.posted` rows (task 7.2, reaction polling).
 */
export async function recentReviewTargets(
  db: Db,
  since: Date,
): Promise<{ readonly installationId: number; readonly target: string }[]> {
  const latest = sql`max(${auditLog.at})`;
  const rows = await db
    .select({ installationId: auditLog.installationId, target: auditLog.target })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.action, 'review.posted'),
        gte(auditLog.at, since),
        isNotNull(auditLog.installationId),
        isNotNull(auditLog.target),
      ),
    )
    .groupBy(auditLog.installationId, auditLog.target)
    .orderBy(desc(latest));
  return rows.flatMap(({ installationId, target }) =>
    installationId === null || target === null ? [] : [{ installationId, target }],
  );
}
