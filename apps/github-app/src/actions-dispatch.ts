import { Octokit } from '@octokit/core';
import { z } from 'zod';
import {
  ReviewRequestSchema,
  type ReviewRequest,
  type ReviewStarter,
  type StartReviewResult,
} from './review-request.js';

/**
 * The hosted mode's review starter (D80): instead of starting a Temporal workflow, the receiver
 * dispatches the `review.yml` GitHub Actions workflow in the codewarden repository, which runs
 * `npm run review:once` on a fresh runner. The token is a fine-grained PAT with Actions read and
 * write on that repository only; the GitHub App gets no new permission.
 *
 * `workflow_dispatch` inputs are strings, and GitHub has accepted at most 10 of them (verify
 * whether the limit is higher now), so the review request travels as exactly 10 string inputs.
 * Both sides validate them with `ReviewDispatchInputsSchema`. The optional `ownerType` is not
 * carried: the runner records the installation as a `User` account when it creates its row.
 */

/** The workflow file in `.github/workflows/` and the branch it runs from. */
export const REVIEW_DISPATCH_WORKFLOW = 'review.yml';
export const REVIEW_DISPATCH_REF = 'main';

/** The receiver must answer GitHub within 10 s; one dispatch attempt gets at most this long. */
export const DISPATCH_TIMEOUT_MS = 3000;
/** One retry, after this delay, for a 5xx answer or no answer at all. */
export const DISPATCH_RETRY_DELAY_MS = 1000;

const positiveId = z
  .string()
  .regex(/^[1-9][0-9]{0,15}$/u)
  .transform(Number)
  .refine(Number.isSafeInteger);
const flag = z.enum(['true', 'false']).transform((value) => value === 'true');
const commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);

/** The workflow's inputs, all strings, as GitHub passes them (the names match `review.yml`). */
export const ReviewDispatchInputsSchema = z.strictObject({
  delivery_id: z.string().regex(/^[A-Za-z0-9-]{1,64}$/u),
  installation_id: positiveId,
  repo_id: positiveId,
  repo_full_name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/u),
  repo_private: flag,
  pr_number: positiveId,
  head_sha: commit,
  base_sha: commit,
  action: z.string().regex(/^[a-z_]{1,64}$/u),
  from_fork: flag,
});
/** The inputs as sent: every value a string (`'true'`/`'false'` for the two flags). */
export type ReviewDispatchInputs = Readonly<
  Record<keyof z.input<typeof ReviewDispatchInputsSchema>, string>
>;

/** A review request as the workflow's string inputs; refuses a request the runner would reject. */
export function reviewDispatchInputs(request: ReviewRequest): ReviewDispatchInputs {
  const checked = ReviewRequestSchema.parse(request);
  const inputs: ReviewDispatchInputs = {
    delivery_id: checked.deliveryId,
    installation_id: String(checked.installationId),
    repo_id: String(checked.repositoryId),
    repo_full_name: checked.repositoryFullName,
    repo_private: String(checked.repositoryPrivate),
    pr_number: String(checked.pullNumber),
    head_sha: checked.headSha,
    base_sha: checked.baseSha,
    action: checked.action,
    from_fork: String(checked.fromFork),
  };
  // The receiver checks what it sends with the runner's own schema.
  ReviewDispatchInputsSchema.parse(inputs);
  return inputs;
}

/** The runner's side: the workflow's inputs back into a validated review request. */
export function reviewRequestFromDispatchInputs(inputs: unknown): ReviewRequest {
  const parsed = ReviewDispatchInputsSchema.parse(inputs);
  return ReviewRequestSchema.parse({
    deliveryId: parsed.delivery_id,
    installationId: parsed.installation_id,
    repositoryId: parsed.repo_id,
    repositoryFullName: parsed.repo_full_name,
    repositoryPrivate: parsed.repo_private,
    pullNumber: parsed.pr_number,
    action: parsed.action,
    headSha: parsed.head_sha,
    baseSha: parsed.base_sha,
    fromFork: parsed.from_fork,
  });
}

/** The dispatch failed; the message holds the HTTP status only, never the token or a URL. */
export class ActionsDispatchError extends Error {
  /** GitHub's HTTP status, or undefined when no answer came (timeout, network). */
  readonly status: number | undefined;

  constructor(status: number | undefined) {
    super(
      `the review workflow could not be dispatched (${status === undefined ? 'no answer' : `HTTP ${String(status)}`})`,
    );
    this.name = 'ActionsDispatchError';
    this.status = status;
  }
}

/** The part of Octokit's `request` the starter uses, so tests can pass a fake. */
export type DispatchRequest = (
  route: string,
  params: Readonly<Record<string, unknown>>,
) => Promise<{ readonly status: number }>;

/**
 * Octokit with the dispatch token; each attempt is cut off after `DISPATCH_TIMEOUT_MS`. Tests
 * pass their own `fetch`, so no request leaves the process.
 */
export function createDispatchRequest(token: string, fetchImpl?: typeof fetch): DispatchRequest {
  const octokit = new Octokit({ auth: token, userAgent: 'codewarden' });
  return async (route, params) => {
    const response = await octokit.request(route, {
      ...params,
      request: {
        signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
        ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
      },
    });
    return { status: response.status };
  };
}

const statusOf = (error: unknown): number | undefined =>
  typeof error === 'object' &&
  error !== null &&
  'status' in error &&
  typeof error.status === 'number' &&
  error.status >= 100
    ? error.status
    : undefined;

export interface ActionsReviewStarterOptions {
  readonly request: DispatchRequest;
  /** `owner/name` of the repository holding `review.yml`. */
  readonly repository: string;
  /** Waits before the retry; tests pass a fake that doesn't wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Dispatches `review.yml` on `main` with the request as inputs. GitHub answers 204 once the run
 * is queued, which counts as `started`; Actions has no workflow IDs to deduplicate on, so the
 * runner itself skips a commit already reviewed, and the workflow's concurrency group runs one
 * review per (repository, PR, head commit) at a time. A 5xx or no answer is retried once; any
 * other failure throws `ActionsDispatchError`, and the receiver releases the delivery.
 */
export function createActionsReviewStarter(options: ActionsReviewStarterOptions): ReviewStarter {
  const [owner, repo] = options.repository.split('/');
  if (owner === undefined || repo === undefined) {
    throw new ActionsDispatchError(undefined);
  }
  const wait =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const dispatch = async (inputs: ReviewDispatchInputs): Promise<void> => {
    let status: number | undefined;
    try {
      ({ status } = await options.request(
        'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches',
        { owner, repo, workflow_id: REVIEW_DISPATCH_WORKFLOW, ref: REVIEW_DISPATCH_REF, inputs },
      ));
    } catch (error) {
      throw new ActionsDispatchError(statusOf(error));
    }
    // 204 No Content (200 if GitHub returns the run's details); anything else is unexpected.
    if (status !== 204 && status !== 200) throw new ActionsDispatchError(status);
  };
  return {
    async start(request: ReviewRequest): Promise<StartReviewResult> {
      const inputs = reviewDispatchInputs(request);
      try {
        await dispatch(inputs);
      } catch (error) {
        const retryable = error instanceof ActionsDispatchError && (error.status ?? 500) >= 500;
        if (!retryable) throw error;
        await wait(DISPATCH_RETRY_DELAY_MS);
        await dispatch(inputs);
      }
      return 'started';
    },
  };
}

/** The review starter for `CODEWARDEN_REVIEW_BACKEND=actions`. */
export function actionsReviewStarter(backend: {
  readonly token: string;
  readonly repository: string;
}): ReviewStarter {
  return createActionsReviewStarter({
    request: createDispatchRequest(backend.token),
    repository: backend.repository,
  });
}
