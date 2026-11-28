import type { ReviewRequest } from '@codewarden/github-app';

/**
 * What the `reviewPullRequest` workflow and its activities exchange. Workflow code imports this
 * file, so it holds types and plain constants only. Scan and triage results stay out of workflow
 * history: activities pass a `reportId` (storage lands with task 4.6) so payloads stay small.
 */

export const CHECK_CONCLUSIONS = ['success', 'neutral', 'failure'] as const;
export type CheckConclusion = (typeof CHECK_CONCLUSIONS)[number];

export interface CheckRun {
  readonly checkRunId: number;
}

/** Directory names inside a workspace: the git directory, the head and the base checkouts. */
export const WORKSPACE_LAYOUT = { gitDir: 'git', head: 'head', base: 'base' } as const;

export interface Workspace {
  /** Directory holding `head/` and `base/` checkouts (see `WORKSPACE_LAYOUT`). */
  readonly workspace: string;
}

export interface CheckedOutWorkspace extends Workspace {
  /** The commit in `base/` and the diff's base: the PR's merge base (D53). */
  readonly diffBase: string;
}

export interface ScanResult {
  readonly reportId: string;
  readonly findingCount: number;
  /** False when a scanner failed or timed out; the check run then concludes `neutral` at best. */
  readonly complete: boolean;
  readonly failedScanners: readonly string[];
}

export interface TriageResult {
  /** `skipped` without the provider's credentials: the review posts unreviewed findings. */
  readonly status: 'run' | 'skipped';
  readonly triagedCount: number;
  readonly costUsd: number;
  /**
   * The per-review budget or the lifetime cap (D77) ran out; the remaining findings are posted
   * untriaged with a note.
   */
  readonly budgetExhausted: boolean;
}

export interface PostReviewInput {
  readonly request: ReviewRequest;
  readonly workspace: string;
  readonly checkRunId: number;
  readonly scan: ScanResult;
  readonly triage: TriageResult;
}

export interface PostedReview {
  readonly conclusion: CheckConclusion;
  readonly commentsPosted: number;
}

export interface ConcludeCheckRunInput {
  readonly request: ReviewRequest;
  readonly checkRunId: number;
  readonly conclusion: CheckConclusion;
  /** A fixed reason code shown in the check run, never error text. */
  readonly reason: 'review-failed';
}

/** The activities, implemented by `createReviewActivities` (stubs until tasks 4.5 to 4.7). */
export interface ReviewActivities {
  startCheckRun(request: ReviewRequest): Promise<CheckRun>;
  checkout(request: ReviewRequest): Promise<CheckedOutWorkspace>;
  scan(input: {
    readonly request: ReviewRequest;
    readonly workspace: string;
    readonly diffBase: string;
  }): Promise<ScanResult>;
  triage(input: {
    readonly request: ReviewRequest;
    readonly workspace: string;
    readonly reportId: string;
  }): Promise<TriageResult>;
  postReview(input: PostReviewInput): Promise<PostedReview>;
  concludeCheckRun(input: ConcludeCheckRunInput): Promise<void>;
  cleanup(input: Workspace): Promise<void>;
}

export interface ReviewOutcome {
  readonly conclusion: CheckConclusion;
  readonly findingCount: number;
  readonly commentsPosted: number;
}

/**
 * Error names Temporal must not retry: a retry can't fix them. Activities throw `Error`
 * subclasses with these names (CLAUDE.md: mark non-retryable errors explicitly).
 */
export const NON_RETRYABLE_ERRORS = [
  'NotImplementedError',
  'ConfigError',
  'CheckoutTooLargeError',
  'WorkspaceOutsideRootError',
  'ReportMissingError',
] as const;
