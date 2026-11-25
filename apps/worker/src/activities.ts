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

/**
 * The review activities. Stubs until checkout (4.5), scan and triage (4.6) and the GitHub
 * calls (4.7) land; `cleanup` already does nothing safely.
 */
export function createReviewActivities(): ReviewActivities {
  return {
    startCheckRun: notYet('4.7'),
    checkout: notYet('4.5'),
    scan: notYet('4.6'),
    triage: notYet('4.6'),
    postReview: notYet('4.7'),
    concludeCheckRun: notYet('4.7'),
    cleanup: () => Promise.resolve(),
  };
}
