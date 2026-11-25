import { z } from 'zod';
import { summarisePullRequestEvent, type PullRequestEvent } from './events.js';

/**
 * What the receiver hands to the `reviewPullRequest` workflow: IDs and commits only, taken from a
 * verified, parsed webhook. The worker re-reads everything else from the GitHub API.
 */
export const ReviewRequestSchema = z
  .object({
    deliveryId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/u),
    installationId: z.number().int().positive(),
    repositoryId: z.number().int().positive(),
    repositoryFullName: z.string().min(3).max(140),
    repositoryPrivate: z.boolean(),
    pullNumber: z.number().int().positive(),
    action: z.string().min(1).max(64),
    headSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
    baseSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
    fromFork: z.boolean(),
    /** The repository owner's account type, for the installations table (task 4.8). */
    ownerType: z.enum(['User', 'Organization']).optional(),
  })
  .strict();
export type ReviewRequest = z.infer<typeof ReviewRequestSchema>;

export function reviewRequestFrom(event: PullRequestEvent, deliveryId: string): ReviewRequest {
  return ReviewRequestSchema.parse({
    deliveryId,
    installationId: event.installation.id,
    repositoryId: event.repository.id,
    repositoryFullName: event.repository.full_name,
    repositoryPrivate: event.repository.private,
    pullNumber: event.number,
    action: event.action,
    headSha: event.pull_request.head.sha,
    baseSha: event.pull_request.base.sha,
    fromFork: summarisePullRequestEvent(event).fromFork,
    ...(event.repository.owner?.type === undefined
      ? {}
      : { ownerType: event.repository.owner.type === 'Organization' ? 'Organization' : 'User' }),
  });
}

/**
 * One review per (repository, PR, head commit). Starting a workflow whose ID is already running
 * or completed is refused by Temporal, so redelivered or duplicate webhooks can't review twice.
 * The numeric repository ID survives renames and transfers.
 */
export function reviewWorkflowId(request: ReviewRequest): string {
  return `review:${String(request.repositoryId)}:${String(request.pullNumber)}:${request.headSha}`;
}

export type StartReviewResult = 'started' | 'already-started';

/** Starts the review workflow. The Temporal implementation arrives with PLAN.md task 4.4. */
export interface ReviewStarter {
  start(request: ReviewRequest): Promise<StartReviewResult>;
}

/** Thrown when no review queue is wired in; the receiver answers 503 so the delivery can be retried. */
export class ReviewQueueUnavailableError extends Error {
  constructor() {
    super('the review queue is not available');
    this.name = 'ReviewQueueUnavailableError';
  }
}

/** The starter used until a Temporal client is configured: every review request gets a 503. */
export const unavailableReviewStarter: ReviewStarter = {
  start: () => Promise.reject(new ReviewQueueUnavailableError()),
};
