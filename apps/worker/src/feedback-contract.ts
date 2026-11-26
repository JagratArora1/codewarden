import type { FeedbackRequest } from '@codewarden/github-app';

/**
 * What the `recordFeedback` workflow and its activity exchange (task 7.1). Workflow code imports
 * this file, so it holds types and plain constants only.
 */

export const FEEDBACK_OUTCOMES = [
  /** Stored, acknowledged with a reaction and audited. */
  'recorded',
  /** This reply was stored before (a retried activity or a restarted workflow). */
  'duplicate',
  /** The parent comment isn't the App's own, or carries no finding marker. */
  'not-a-finding-comment',
  /** The replying user has no write, maintain or admin role on the repository. */
  'not-permitted',
  /** The worker runs without `DATABASE_URL`, so nothing can be stored. */
  'no-store',
] as const;
export type FeedbackOutcome = (typeof FEEDBACK_OUTCOMES)[number];

export interface FeedbackActivities {
  recordFeedback(request: FeedbackRequest): Promise<FeedbackOutcome>;
}

/** What one reaction poll did (task 7.2): counts only. */
export interface ReactionPollSummary {
  readonly pullRequests: number;
  readonly comments: number;
  readonly recorded: number;
}

export interface ReactionActivities {
  pollFeedbackReactions(): Promise<ReactionPollSummary>;
}
