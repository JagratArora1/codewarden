import { CancellationScope, log, proxyActivities } from '@temporalio/workflow';
import type { FeedbackRequest, ReviewRequest } from '@codewarden/github-app';
import type {
  FeedbackActivities,
  FeedbackOutcome,
  ReactionActivities,
  ReactionPollSummary,
} from './feedback-contract.js';
import {
  NON_RETRYABLE_ERRORS,
  type ReviewActivities,
  type ReviewOutcome,
} from './review-contract.js';

/*
 * Workflow code: deterministic, bundled by the Temporal worker, no I/O. Everything that touches
 * GitHub, the disk, scanners or Claude is an activity. Timeouts are constants because workflow
 * code can't read the environment. The scanners run in parallel, so the scan timeout covers
 * two rounds at the per-scanner maximum (CODEWARDEN_SCAN_TIMEOUT_SECONDS, at most 1800 s)
 * plus the diff and margin.
 */
const nonRetryableErrorTypes = [...NON_RETRYABLE_ERRORS];

/** GitHub API calls: short, retried with backoff through rate limits and 5xx responses. */
const github = proxyActivities<
  Pick<ReviewActivities, 'startCheckRun' | 'postReview' | 'concludeCheckRun'>
>({
  startToCloseTimeout: '2 minutes',
  retry: {
    initialInterval: '5 seconds',
    backoffCoefficient: 2,
    maximumInterval: '2 minutes',
    maximumAttempts: 6,
    nonRetryableErrorTypes,
  },
});

/** Fetching the PR's commits and deleting the workspace. */
const workspaces = proxyActivities<Pick<ReviewActivities, 'checkout' | 'cleanup'>>({
  startToCloseTimeout: '10 minutes',
  // The activity heartbeats every 10 s; 3 minutes absorbs a busy PC (D79) and still notices a
  // dead worker quickly.
  heartbeatTimeout: '3 minutes',
  retry: {
    initialInterval: '10 seconds',
    backoffCoefficient: 2,
    maximumAttempts: 3,
    nonRetryableErrorTypes,
  },
});

/** Scanners are deterministic; the retries cover a crashed container or a starved worker (D79). */
const scanning = proxyActivities<Pick<ReviewActivities, 'scan'>>({
  startToCloseTimeout: '70 minutes',
  // The activity heartbeats every 10 s; 3 minutes absorbs a busy PC (D79) and still notices a
  // dead worker quickly.
  heartbeatTimeout: '3 minutes',
  retry: { initialInterval: '30 seconds', maximumAttempts: 3, nonRetryableErrorTypes },
});

/** The Anthropic SDK retries each call first; these attempts cover longer outages. */
const triaging = proxyActivities<Pick<ReviewActivities, 'triage'>>({
  startToCloseTimeout: '30 minutes',
  // The activity heartbeats every 10 s; 3 minutes absorbs a busy PC (D79) and still notices a
  // dead worker quickly.
  heartbeatTimeout: '3 minutes',
  retry: {
    initialInterval: '30 seconds',
    backoffCoefficient: 2,
    maximumAttempts: 3,
    nonRetryableErrorTypes,
  },
});

/**
 * Reviews one pull request at one head commit (workflow ID `review:<repo>:<PR>:<head sha>`).
 * The check run never stays in progress: on any failure it is concluded `neutral` before the
 * workflow fails, and the workspace is always deleted, even when the workflow is cancelled.
 */
export async function reviewPullRequest(request: ReviewRequest): Promise<ReviewOutcome> {
  const { checkRunId } = await github.startCheckRun(request);
  let workspace: string | undefined;
  try {
    const checkedOut = await workspaces.checkout(request);
    workspace = checkedOut.workspace;
    const scan = await scanning.scan({ request, workspace, diffBase: checkedOut.diffBase });
    const triage = await triaging.triage({ request, workspace, reportId: scan.reportId });
    const posted = await github.postReview({ request, workspace, checkRunId, scan, triage });
    return {
      conclusion: posted.conclusion,
      findingCount: scan.findingCount,
      commentsPosted: posted.commentsPosted,
    };
  } catch (error) {
    await CancellationScope.nonCancellable(() =>
      github.concludeCheckRun({
        request,
        checkRunId,
        conclusion: 'neutral',
        reason: 'review-failed',
      }),
    ).catch(() => {
      log.warn('could not conclude the check run after a failed review', { checkRunId });
    });
    throw error;
  } finally {
    const toDelete = workspace;
    if (toDelete !== undefined) {
      await CancellationScope.nonCancellable(() => workspaces.cleanup({ workspace: toDelete }));
    }
  }
}

/** The feedback activity makes three or four GitHub calls and one insert. */
const feedbackRecording = proxyActivities<FeedbackActivities>({
  startToCloseTimeout: '2 minutes',
  retry: {
    initialInterval: '5 seconds',
    backoffCoefficient: 2,
    maximumInterval: '2 minutes',
    maximumAttempts: 6,
    nonRetryableErrorTypes,
  },
});

/**
 * Records one `/codewarden fp|tp` reply (workflow ID `feedback:<repo>:<reply comment>`, task 7.1).
 * The checks and the insert live in the activity; the insert is keyed on the reply, so a retry
 * can't store it twice.
 */
export async function recordFeedback(request: FeedbackRequest): Promise<FeedbackOutcome> {
  return feedbackRecording.recordFeedback(request);
}

/** One poll visits up to 50 PRs, a few calls each. */
const reactionPolling = proxyActivities<ReactionActivities>({
  startToCloseTimeout: '15 minutes',
  retry: {
    initialInterval: '1 minute',
    backoffCoefficient: 2,
    maximumAttempts: 3,
    nonRetryableErrorTypes,
  },
});

/**
 * Reads 👍 and 👎 reactions on codewarden's comments (task 7.2). GitHub sends no webhook for
 * reactions, so this runs as a Temporal cron workflow (`feedback-reactions`, hourly) that the
 * worker starts once; reactions are stored keyed on their own ID, so polling again is harmless.
 */
export async function pollFeedbackReactions(): Promise<ReactionPollSummary> {
  return reactionPolling.pollFeedbackReactions();
}
