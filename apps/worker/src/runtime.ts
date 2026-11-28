import { createScanTarget, type createLogger, type Env, type SpendLedger } from '@codewarden/core';
import { createPgFeedbackStore, recentReviewTargets, type Db } from '@codewarden/db';
import type { ReviewActivityDeps } from './activities.js';
import type { WorkerConfig } from './config.js';
import type { ReactionActivities } from './feedback-contract.js';
import type { GitHub } from './github.js';
import { mergeBase } from './github-activities.js';
import {
  createReactionActivities,
  parseReviewTarget,
  REACTION_POLL_WINDOW_MS,
  type ReviewedPullRequest,
} from './reactions.js';
import type { AuditRecorder, UsageStore } from './triage.js';

type Logger = ReturnType<typeof createLogger>;

/**
 * The review activities' dependencies from the worker configuration, shared by the Temporal
 * worker (`main.ts`) and the hosted one-shot runner (`review-once-cli.ts`, D80), so both review
 * a pull request with exactly the same checkout, scanners, triage and GitHub calls.
 */
export function reviewActivityDeps(options: {
  readonly config: WorkerConfig;
  readonly github: GitHub;
  readonly audit: AuditRecorder;
  /** Provider credentials and the core config for triage. */
  readonly env: Env;
  readonly log: Logger;
  /** Daily budgets and the usage ledger; absent without a database. */
  readonly usage?: UsageStore | undefined;
  /** The lifetime spend ledger (D77). Default: the file ledger. */
  readonly spendLedger?: SpendLedger | undefined;
}): ReviewActivityDeps {
  const { config, github, audit } = options;
  return {
    checkout: {
      workspaceRoot: config.checkout.workspaceRoot,
      limits: {
        maxFiles: config.checkout.maxFiles,
        maxBytes: config.checkout.maxBytes,
        timeoutMs: config.checkout.timeoutSeconds * 1000,
      },
      token: (installationId) => github.installationToken(installationId),
      mergeBase: (request) => mergeBase(github, request),
    },
    // The Docker sandbox in production, which scans `dir` mounted at `/src`; local scanner
    // processes in development only (D29), which scan `dir` itself. Shared with the MCP server.
    scan: {
      scannerFor: (dir) => createScanTarget(config, dir),
      gitTimeoutMs: config.checkout.timeoutSeconds * 1000,
    },
    triage: {
      env: options.env,
      logger: options.log,
      audit,
      ...(options.usage === undefined ? {} : { usage: options.usage }),
      ...(options.spendLedger === undefined ? {} : { spendLedger: options.spendLedger }),
    },
    github,
    audit,
  };
}

/** Audit rows to the log, for runs without a database. */
export function logAuditRecorder(log: Logger): AuditRecorder {
  return {
    record: (entry) => {
      log.info({ audit: entry }, 'audit');
      return Promise.resolve();
    },
  };
}

/**
 * PRs codewarden posted a review on within the polling window, from the audit log's
 * `review.posted` rows, newest first (task 7.2).
 */
export function reviewedPullRequestsFrom(
  db: Db,
  now: () => number = Date.now,
): () => Promise<ReviewedPullRequest[]> {
  return async () =>
    (await recentReviewTargets(db, new Date(now() - REACTION_POLL_WINDOW_MS))).flatMap(
      ({ installationId, target }) => parseReviewTarget(installationId, target) ?? [],
    );
}

/**
 * The reaction poll against Postgres, shared by the Temporal worker's cron workflow (`main.ts`)
 * and the hosted `npm run reactions:once` (D83): reviewed PRs from the audit log, reactions into
 * `finding_feedback`.
 */
export function databaseReactionActivities(options: {
  readonly github: Pick<GitHub, 'api' | 'appSlug'>;
  readonly audit: AuditRecorder;
  readonly db: Db;
}): ReactionActivities {
  return createReactionActivities({
    github: options.github,
    audit: options.audit,
    store: createPgFeedbackStore(options.db),
    reviewedPullRequests: reviewedPullRequestsFrom(options.db),
  });
}
