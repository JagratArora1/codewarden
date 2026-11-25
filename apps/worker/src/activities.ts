import { checkoutPullRequest, removeWorkspace, type CheckoutDeps } from './checkout.js';
import { createGitHubActivities, type GitHubActivityDeps } from './github-activities.js';
import { withHeartbeat } from './heartbeat.js';
import type { ReviewActivities } from './review-contract.js';
import { scanPullRequest, type ScanDeps } from './scan.js';
import { triagePullRequest, type AuditRecorder, type TriageDeps } from './triage.js';

/** For an activity whose implementation hasn't landed; non-retryable, so a review fails fast. */
export class NotImplementedError extends Error {
  constructor(task: string) {
    super(`not implemented yet (PLAN.md task ${task})`);
    this.name = 'NotImplementedError';
  }
}

export interface ReviewActivityDeps {
  readonly checkout: CheckoutDeps;
  readonly scan: ScanDeps;
  readonly triage: TriageDeps;
  readonly github: GitHubActivityDeps['github'];
  /** Audit rows for GitHub actions (task 4.8). */
  readonly audit?: AuditRecorder;
}

/**
 * The review activities: checkout and cleanup (task 4.5), scan and triage (4.6), and the GitHub
 * check run and review (4.7).
 */
export function createReviewActivities(deps: ReviewActivityDeps): ReviewActivities {
  const github = createGitHubActivities({
    github: deps.github,
    ...(deps.audit === undefined ? {} : { audit: deps.audit }),
  });
  return {
    startCheckRun: (request) => github.startCheckRun(request),
    checkout: (request) => withHeartbeat(() => checkoutPullRequest(request, deps.checkout)),
    scan: (input) => withHeartbeat(() => scanPullRequest(input, deps.scan)),
    triage: (input) => withHeartbeat(() => triagePullRequest(input, deps.triage)),
    postReview: (input) => github.postReview(input),
    concludeCheckRun: (input) => github.concludeCheckRun(input),
    cleanup: ({ workspace }) => removeWorkspace(workspace, deps.checkout.workspaceRoot),
  };
}
