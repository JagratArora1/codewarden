import { checkoutPullRequest, removeWorkspace, type CheckoutDeps } from './checkout.js';
import type { ReviewActivities } from './review-contract.js';

/** An activity whose implementation hasn't landed; non-retryable, so a review fails fast. */
export class NotImplementedError extends Error {
  constructor(task: string) {
    super(`not implemented yet (PLAN.md task ${task})`);
    this.name = 'NotImplementedError';
  }
}

const notYet = (task: string) => (): Promise<never> =>
  Promise.reject(new NotImplementedError(task));

export interface ReviewActivityDeps {
  readonly checkout: CheckoutDeps;
}

/**
 * The review activities. Checkout and cleanup are real (task 4.5); scan and triage (4.6) and the
 * GitHub calls (4.7) are stubs until they land.
 */
export function createReviewActivities(deps: ReviewActivityDeps): ReviewActivities {
  return {
    startCheckRun: notYet('4.7'),
    checkout: (request) => checkoutPullRequest(request, deps.checkout),
    scan: notYet('4.6'),
    triage: notYet('4.6'),
    postReview: notYet('4.7'),
    concludeCheckRun: notYet('4.7'),
    cleanup: ({ workspace }) => removeWorkspace(workspace, deps.checkout.workspaceRoot),
  };
}
