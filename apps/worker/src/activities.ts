import { checkoutPullRequest, removeWorkspace, type CheckoutDeps } from './checkout.js';
import type { ReviewActivities } from './review-contract.js';
import { scanPullRequest, type ScanDeps } from './scan.js';
import { triagePullRequest, type TriageDeps } from './triage.js';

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
  readonly scan: ScanDeps;
  readonly triage: TriageDeps;
}

/**
 * The review activities: checkout and cleanup (task 4.5), scan and triage (4.6). The GitHub
 * calls are stubs until task 4.7.
 */
export function createReviewActivities(deps: ReviewActivityDeps): ReviewActivities {
  return {
    startCheckRun: notYet('4.7'),
    checkout: (request) => checkoutPullRequest(request, deps.checkout),
    scan: (input) => scanPullRequest(input, deps.scan),
    triage: (input) => triagePullRequest(input, deps.triage),
    postReview: notYet('4.7'),
    concludeCheckRun: notYet('4.7'),
    cleanup: ({ workspace }) => removeWorkspace(workspace, deps.checkout.workspaceRoot),
  };
}
