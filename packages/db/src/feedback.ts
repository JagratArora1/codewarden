import { and, asc, inArray, isNull } from 'drizzle-orm';
import type { Db } from './client.js';
import { findingFeedback, type FEEDBACK_SIGNALS, type FEEDBACK_SOURCES } from './schema.js';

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

    /** Feedback not yet exported to the eval dataset, oldest first (`eval:import-feedback`). */
    async listUnexported(limit = 1000): Promise<StoredFeedback[]> {
      const rows = await db
        .select()
        .from(findingFeedback)
        .where(isNull(findingFeedback.exportedAt))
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
