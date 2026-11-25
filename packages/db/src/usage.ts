import { and, eq, gte, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { auditLog, installations, usageLedger } from './schema.js';

/**
 * Budgets and rate limits from Postgres (task 4.8). Installations are keyed by GitHub's
 * installation ID; the row is created on first use, so `usage_ledger` can reference it.
 */

export interface InstallationRef {
  readonly githubInstallationId: number;
  readonly accountLogin: string;
  readonly accountType: 'User' | 'Organization';
}

export interface UsageEntry {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUsd: number;
}

const HOUR_MS = 60 * 60 * 1000;

/** Midnight UTC of the given day: daily budgets reset then. */
export function startOfUtcDay(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}

export function createPgUsageStore(db: Db, defaults: { readonly dailyBudgetUsd: number }) {
  async function ensureInstallation(ref: InstallationRef) {
    const [row] = await db
      .insert(installations)
      .values({
        githubInstallationId: ref.githubInstallationId,
        accountLogin: ref.accountLogin,
        accountType: ref.accountType,
      })
      .onConflictDoUpdate({
        target: installations.githubInstallationId,
        set: { accountLogin: ref.accountLogin },
      })
      .returning({ id: installations.id, dailyBudgetUsd: installations.dailyBudgetUsd });
    if (row === undefined) throw new Error('the installation upsert returned no row');
    return row;
  }

  return {
    /** The installation's daily budget (its own, else the default) and what it spent today (UTC). */
    async budget(
      ref: InstallationRef,
      now: Date = new Date(),
    ): Promise<{ readonly dailyBudgetUsd: number; readonly spentTodayUsd: number }> {
      const installation = await ensureInstallation(ref);
      const [spent] = await db
        .select({ total: sql<string | null>`sum(${usageLedger.costUsd})` })
        .from(usageLedger)
        .where(
          and(
            eq(usageLedger.installationId, installation.id),
            gte(usageLedger.createdAt, startOfUtcDay(now)),
          ),
        );
      return {
        dailyBudgetUsd: installation.dailyBudgetUsd ?? defaults.dailyBudgetUsd,
        spentTodayUsd: Number(spent?.total ?? 0),
      };
    },

    /** Records one review's LLM usage. */
    async record(ref: InstallationRef, entry: UsageEntry): Promise<void> {
      const installation = await ensureInstallation(ref);
      await db.insert(usageLedger).values({ installationId: installation.id, ...entry });
    },
  };
}

/**
 * Counts reviews started in the last hour from the audit log (`review.requested` with result
 * `started`), so the count survives restarts and needs no extra table. Matches the receiver's
 * `ReviewLimiter` structurally.
 */
export function createPgReviewLimiter(
  db: Db,
  defaults: { readonly reviewsPerHour: number },
  now: () => Date = () => new Date(),
) {
  return {
    async allow(githubInstallationId: number): Promise<boolean> {
      const [own] = await db
        .select({ perHour: installations.reviewsPerHour })
        .from(installations)
        .where(eq(installations.githubInstallationId, githubInstallationId));
      const limit = own?.perHour ?? defaults.reviewsPerHour;
      const [started] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.installationId, githubInstallationId),
            eq(auditLog.action, 'review.requested'),
            sql`${auditLog.details} ->> 'result' = 'started'`,
            gte(auditLog.at, new Date(now().getTime() - HOUR_MS)),
          ),
        );
      return (started?.count ?? 0) < limit;
    },
    recordStart: (): Promise<void> => Promise.resolve(),
  };
}
