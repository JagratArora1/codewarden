import { ConfigError, hasTriageCredentials, loadCoreConfig, type Env } from '@codewarden/core';
import {
  ReviewRequestSchema,
  reviewRequestFromDispatchInputs,
  type ReviewRequest,
} from '@codewarden/github-app';
import type { WorkerConfig } from './config.js';
import { errorName, parseRequestText, withRetries, type RetryPolicy } from './one-shot.js';
import type { ReviewActivities, ReviewOutcome } from './review-contract.js';

export { MAX_REQUEST_BYTES } from './one-shot.js';

/**
 * The hosted mode's one-shot review (D80): what the `reviewPullRequest` workflow does, in the
 * same order and with the same activity functions, without Temporal. `npm run review:once` runs it
 * on a GitHub Actions runner dispatched by the receiver (`.github/workflows/review.yml`).
 *
 * - Order: start the check run, check out, scan in the Docker sandbox, triage (skipped without
 *   credentials), post the review and conclude the check run, then delete the workspace.
 * - Idempotency: the activities' own (the check run reused by `external_id`, the review and
 *   finding markers), plus a check that the commit's review hasn't already finished, as
 *   Temporal's `ALLOW_DUPLICATE_FAILED_ONLY` does for a workflow ID.
 * - Failure: the check run is concluded `neutral` (`review-failed`) and the error is rethrown,
 *   so the process exits non-zero and the Actions run fails visibly.
 * - Retries: each step gets the workflow's attempt count, with shorter waits; errors in
 *   `NON_RETRYABLE_ERRORS` are not retried.
 */

type Logger = Readonly<{
  info: (fields: object, message: string) => void;
  warn: (fields: object, message: string) => void;
}>;

/** Attempts and the first wait per step, as in `workflows.ts` (D50, D79). */
export const ONE_SHOT_RETRIES = {
  github: { attempts: 6, firstDelayMs: 5_000 },
  workspace: { attempts: 3, firstDelayMs: 10_000 },
  scan: { attempts: 3, firstDelayMs: 30_000 },
  triage: { attempts: 3, firstDelayMs: 30_000 },
} as const;
const MAX_DELAY_MS = 60_000;

export interface ReviewOnceDeps {
  readonly activities: ReviewActivities;
  /** Whether this commit's review already finished (`reviewCompleted` in github-activities). */
  readonly reviewCompleted: (request: ReviewRequest) => Promise<boolean>;
  readonly log: Logger;
  /** Waits between attempts; tests pass a fake that doesn't wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export type ReviewOnceOutcome =
  ({ readonly status: 'reviewed' } & ReviewOutcome) | { readonly status: 'already-reviewed' };

export async function runReviewOnce(
  request: ReviewRequest,
  deps: ReviewOnceDeps,
): Promise<ReviewOnceOutcome> {
  const { activities, log } = deps;
  const ids = {
    deliveryId: request.deliveryId,
    installationId: request.installationId,
    repositoryId: request.repositoryId,
    pullNumber: request.pullNumber,
  };

  function attempt<T>(
    step: string,
    policy: Omit<RetryPolicy, 'maxDelayMs'>,
    work: () => Promise<T>,
  ): Promise<T> {
    return withRetries(
      work,
      { ...policy, maxDelayMs: MAX_DELAY_MS },
      {
        sleep: deps.sleep,
        onRetry: (n, error) => {
          log.warn({ ...ids, step, attempt: n, error: errorName(error) }, 'retrying a review step');
        },
      },
    );
  }

  if (
    await attempt('reviewCompleted', ONE_SHOT_RETRIES.github, () => deps.reviewCompleted(request))
  ) {
    log.info(ids, 'review already completed for this commit');
    return { status: 'already-reviewed' };
  }

  const { checkRunId } = await attempt('startCheckRun', ONE_SHOT_RETRIES.github, () =>
    activities.startCheckRun(request),
  );
  let workspace: string | undefined;
  try {
    const checkedOut = await attempt('checkout', ONE_SHOT_RETRIES.workspace, () =>
      activities.checkout(request),
    );
    workspace = checkedOut.workspace;
    const scan = await attempt('scan', ONE_SHOT_RETRIES.scan, () =>
      activities.scan({ request, workspace: checkedOut.workspace, diffBase: checkedOut.diffBase }),
    );
    const triage = await attempt('triage', ONE_SHOT_RETRIES.triage, () =>
      activities.triage({ request, workspace: checkedOut.workspace, reportId: scan.reportId }),
    );
    const posted = await attempt('postReview', ONE_SHOT_RETRIES.github, () =>
      activities.postReview({
        request,
        workspace: checkedOut.workspace,
        checkRunId,
        scan,
        triage,
      }),
    );
    log.info(
      {
        ...ids,
        conclusion: posted.conclusion,
        findings: scan.findingCount,
        comments: posted.commentsPosted,
      },
      'review posted',
    );
    return {
      status: 'reviewed',
      conclusion: posted.conclusion,
      findingCount: scan.findingCount,
      commentsPosted: posted.commentsPosted,
    };
  } catch (error) {
    await attempt('concludeCheckRun', ONE_SHOT_RETRIES.github, () =>
      activities.concludeCheckRun({
        request,
        checkRunId,
        conclusion: 'neutral',
        reason: 'review-failed',
      }),
    ).catch((concludeError: unknown) => {
      log.warn(
        { ...ids, checkRunId, error: errorName(concludeError) },
        'could not conclude the check run after a failed review',
      );
    });
    throw error;
  } finally {
    // The runner's disk is discarded after the job, so a failed cleanup only gets logged.
    if (workspace !== undefined) {
      const toDelete = workspace;
      await attempt('cleanup', ONE_SHOT_RETRIES.workspace, () =>
        activities.cleanup({ workspace: toDelete }),
      ).catch((cleanupError: unknown) => {
        log.warn({ ...ids, error: errorName(cleanupError) }, 'could not delete the workspace');
      });
    }
  }
}

/**
 * The request for `review:once`: the workflow's dispatch inputs (as `toJSON(inputs)` writes
 * them), or a review request as the receiver builds it. Both are validated with zod; errors name
 * fields only.
 */
export function parseReviewOnceRequest(text: string): ReviewRequest {
  return parseRequestText(text, ReviewRequestSchema, reviewRequestFromDispatchInputs);
}

/**
 * The hosted runner's own configuration rules (D80):
 * - scanners run only in the Docker sandbox;
 * - a lifetime triage cap (always for OpenAI, D77) needs the Postgres spend ledger, because a
 *   fresh runner's file ledger would restart the cap at zero.
 */
export function checkHostedConfig(
  config: Pick<WorkerConfig, 'sandbox'>,
  env: Env,
): { readonly triage: 'off' | 'uncapped' | 'capped' } {
  const issues: string[] = [];
  if (config.sandbox.mode !== 'docker') {
    issues.push('CODEWARDEN_SANDBOX: must be docker for npm run review:once');
  }
  const core = loadCoreConfig(env);
  const credentials = hasTriageCredentials(env, core.triage.provider);
  const capped = credentials && core.lifetime.budgetUsd !== undefined;
  if (capped && (env.DATABASE_URL ?? '') === '') {
    issues.push(
      'DATABASE_URL: required for triage under a lifetime cap (the spend ledger lives in Postgres)',
    );
  }
  if (issues.length > 0) throw new ConfigError(issues);
  return { triage: !credentials ? 'off' : capped ? 'capped' : 'uncapped' };
}
