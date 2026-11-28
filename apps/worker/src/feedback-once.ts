import {
  FeedbackRequestSchema,
  feedbackRequestFromDispatchInputs,
  type FeedbackRequest,
} from '@codewarden/github-app';
import type {
  FeedbackActivities,
  FeedbackOutcome,
  ReactionActivities,
  ReactionPollSummary,
} from './feedback-contract.js';
import { errorName, parseRequestText, withRetries, type RetryPolicy } from './one-shot.js';

/**
 * Reviewer feedback in hosted mode (D83), without Temporal. GitHub Actions runs:
 *
 * - `npm run feedback:once` from `.github/workflows/feedback.yml`, dispatched by the receiver for
 *   each `/codewarden fp|tp <reason>` reply: the `recordFeedback` activity, unchanged (the parent
 *   must be the App's finding comment, the user must have write access; then store, react,
 *   audit).
 * - `npm run reactions:once` from `.github/workflows/reactions.yml`, hourly: the
 *   `pollFeedbackReactions` activity, unchanged, once.
 *
 * Each gets the Temporal workflow's attempt count (`workflows.ts`); both activities are
 * idempotent (rows are keyed on the reply or reaction ID, and GitHub keeps one +1 per user), so
 * a retry or a second run stores nothing twice.
 */

type Logger = Readonly<{ warn: (fields: object, message: string) => void }>;

/** As `recordFeedback`'s activity options: 6 attempts from 5 s, at most 2 minutes apart. */
export const FEEDBACK_ONCE_RETRIES: RetryPolicy = {
  attempts: 6,
  firstDelayMs: 5_000,
  maxDelayMs: 120_000,
};
/** As `pollFeedbackReactions`'s activity options: 3 attempts, 1 minute then 2 minutes apart. */
export const REACTIONS_ONCE_RETRIES: RetryPolicy = {
  attempts: 3,
  firstDelayMs: 60_000,
  maxDelayMs: 120_000,
};

/**
 * The request for `feedback:once`: `feedback.yml`'s inputs (as `toJSON(inputs)` writes them), or
 * a feedback request as the receiver builds it. Both are validated with zod; errors name fields
 * only, never values (the reason is untrusted text).
 */
export function parseFeedbackOnceRequest(text: string): FeedbackRequest {
  return parseRequestText(text, FeedbackRequestSchema, feedbackRequestFromDispatchInputs);
}

/** IDs only: never the login or the reason. */
export function feedbackLogIds(request: FeedbackRequest) {
  return {
    deliveryId: request.deliveryId,
    installationId: request.installationId,
    repositoryId: request.repositoryId,
    pullNumber: request.pullNumber,
    commentId: request.commentId,
  };
}

/** Records one reply with the activity's retry policy; returns the activity's outcome. */
export async function runFeedbackOnce(
  request: FeedbackRequest,
  deps: {
    readonly activities: FeedbackActivities;
    readonly log: Logger;
    /** Waits between attempts; tests pass a fake that doesn't wait. */
    readonly sleep?: (ms: number) => Promise<void>;
  },
): Promise<FeedbackOutcome> {
  const ids = feedbackLogIds(request);
  return withRetries(() => deps.activities.recordFeedback(request), FEEDBACK_ONCE_RETRIES, {
    sleep: deps.sleep,
    onRetry: (attempt, error) => {
      deps.log.warn({ ...ids, attempt, error: errorName(error) }, 'retrying recordFeedback');
    },
  });
}

/** Polls reactions once with the activity's retry policy; returns the poll's counts. */
export async function runReactionsOnce(deps: {
  readonly activities: ReactionActivities;
  readonly log: Logger;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<ReactionPollSummary> {
  return withRetries(() => deps.activities.pollFeedbackReactions(), REACTIONS_ONCE_RETRIES, {
    sleep: deps.sleep,
    onRetry: (attempt, error) => {
      deps.log.warn({ attempt, error: errorName(error) }, 'retrying pollFeedbackReactions');
    },
  });
}
