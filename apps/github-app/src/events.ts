/**
 * Which `pull_request` webhook actions start a review.
 * `synchronize` fires on every push to the PR branch; the workflow ID is keyed on
 * (repo, PR number, head SHA) in M4 so a redelivered webhook cannot start a duplicate review.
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
