import { z } from 'zod';

/**
 * Which `pull_request` webhook actions start a review.
 * `synchronize` fires on every push to the PR branch; the workflow ID is keyed on
 * (repo, PR number, head SHA) so a redelivered webhook cannot start a duplicate review.
 */
export const REVIEW_TRIGGER_ACTIONS = [
  'opened',
  'synchronize',
  'reopened',
  'ready_for_review',
] as const;

export interface PullRequestEventSummary {
  readonly action: string;
  readonly draft: boolean;
  /** Set when the PR comes from a fork; fork PRs are reviewed but never get secrets or write tokens. */
  readonly fromFork: boolean;
}

export function shouldReview(event: PullRequestEventSummary): boolean {
  if (event.draft) return false;
  return (REVIEW_TRIGGER_ACTIONS as readonly string[]).includes(event.action);
}

const GITHUB_ID = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** A commit ID: SHA-1 (40 hex) or, in SHA-256 repositories, 64 hex. */
const COMMIT_SHA = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
/** `owner/name`: GitHub owners use letters, digits and hyphens; names add `.` and `_`. */
const FULL_NAME = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/u);

/**
 * The fields of a `pull_request` webhook payload that codewarden uses. Everything else (titles,
 * bodies, labels, user profiles) is dropped by the parse and never reaches logs or the workflow.
 */
export const PullRequestEventSchema = z.object({
  action: z.string().min(1).max(64),
  number: GITHUB_ID,
  installation: z.object({ id: GITHUB_ID }),
  repository: z.object({
    id: GITHUB_ID,
    full_name: FULL_NAME,
    private: z.boolean(),
    owner: z.object({ type: z.string().max(32).optional() }).optional(),
  }),
  pull_request: z.object({
    draft: z.boolean().optional(),
    head: z.object({ sha: COMMIT_SHA, repo: z.object({ id: GITHUB_ID }).nullable() }),
    base: z.object({ sha: COMMIT_SHA, repo: z.object({ id: GITHUB_ID }) }),
  }),
});
export type PullRequestEvent = z.infer<typeof PullRequestEventSchema>;

/** A PR is from a fork when its head lives in another repository (or one since deleted). */
export function summarisePullRequestEvent(event: PullRequestEvent): PullRequestEventSummary {
  const { head, base } = event.pull_request;
  return {
    action: event.action,
    draft: event.pull_request.draft ?? false,
    fromFork: head.repo?.id !== base.repo.id,
  };
}
