import { Octokit } from '@octokit/core';
import { z } from 'zod';
import {
  FEEDBACK_SIGNALS,
  FeedbackRequestSchema,
  MAX_STORED_REASON,
  type FeedbackRequest,
  type FeedbackStarter,
  type StartFeedbackResult,
} from './feedback-request.js';
import {
  ReviewRequestSchema,
  type ReviewRequest,
  type ReviewStarter,
  type StartReviewResult,
} from './review-request.js';

/**
 * The hosted mode's starters (D80, D83): instead of starting Temporal workflows, the receiver
 * dispatches GitHub Actions workflows in the codewarden repository: `review.yml` for a review
 * (`npm run review:once`) and `feedback.yml` for a `/codewarden fp|tp` reply
 * (`npm run feedback:once`). The token is a fine-grained PAT with Actions read and write on that
 * repository only; the GitHub App gets no new permission.
 *
 * `workflow_dispatch` inputs are strings. GitHub's docs allow 25 top-level inputs and 65,535
 * characters in all (checked 2026-11-28); codewarden keeps each request to at most 10 inputs, the
 * older limit. Both sides validate them with the same zod schema (`ReviewDispatchInputsSchema`,
 * `FeedbackDispatchInputsSchema`). The review's optional `ownerType` is not carried: the runner
 * records the installation as a `User` account when it creates its row.
 */

/** The workflow files in `.github/workflows/` and the branch they run from. */
export const REVIEW_DISPATCH_WORKFLOW = 'review.yml';
export const FEEDBACK_DISPATCH_WORKFLOW = 'feedback.yml';
export const DISPATCH_REF = 'main';
/** The branch `review.yml` runs from (the same for every dispatched workflow). */
export const REVIEW_DISPATCH_REF = DISPATCH_REF;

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
const deliveryId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/u);
const repoFullName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/u);

/** The workflow's inputs, all strings, as GitHub passes them (the names match `review.yml`). */
export const ReviewDispatchInputsSchema = z.strictObject({
  delivery_id: deliveryId,
  installation_id: positiveId,
  repo_id: positiveId,
  repo_full_name: repoFullName,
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

/**
 * The replying user as one input, `<numeric id>:<login>`, so the feedback request fits in 10
 * inputs. A login has no `:`; the worker checks that the login still belongs to the ID.
 */
const USER_INPUT = /^([1-9][0-9]{0,15}):([A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?)$/u;

/**
 * `feedback.yml`'s inputs (the names match the workflow). The reason is already redacted and
 * capped by the receiver, and is refused here if it holds control characters (a newline could
 * otherwise split a log line).
 */
export const FeedbackDispatchInputsSchema = z.strictObject({
  delivery_id: deliveryId,
  installation_id: positiveId,
  repo_id: positiveId,
  repo_full_name: repoFullName,
  pr_number: positiveId,
  comment_id: positiveId,
  in_reply_to_id: positiveId,
  user: z
    .string()
    .regex(USER_INPUT)
    .transform((value) => {
      const [, id = '', login = ''] = USER_INPUT.exec(value) ?? [];
      return { id: Number(id), login };
    }),
  signal: z.enum(FEEDBACK_SIGNALS),
  reason: z
    .string()
    .min(1)
    .max(MAX_STORED_REASON)
    .refine((value) => !/\p{Cc}/u.test(value), 'must not contain control characters'),
});
/** The feedback inputs as sent: every value a string. */
export type FeedbackDispatchInputs = Readonly<
  Record<keyof z.input<typeof FeedbackDispatchInputsSchema>, string>
>;

/** A feedback request as `feedback.yml`'s string inputs; refuses one the runner would reject. */
export function feedbackDispatchInputs(request: FeedbackRequest): FeedbackDispatchInputs {
  const checked = FeedbackRequestSchema.parse(request);
  const inputs: FeedbackDispatchInputs = {
    delivery_id: checked.deliveryId,
    installation_id: String(checked.installationId),
    repo_id: String(checked.repositoryId),
    repo_full_name: checked.repositoryFullName,
    pr_number: String(checked.pullNumber),
    comment_id: String(checked.commentId),
    in_reply_to_id: String(checked.inReplyToId),
    user: `${String(checked.userId)}:${checked.userLogin}`,
    signal: checked.signal,
    reason: checked.reason,
  };
  // The receiver checks what it sends with the runner's own schema.
  FeedbackDispatchInputsSchema.parse(inputs);
  return inputs;
}

/** The runner's side: `feedback.yml`'s inputs back into a validated feedback request. */
export function feedbackRequestFromDispatchInputs(inputs: unknown): FeedbackRequest {
  const parsed = FeedbackDispatchInputsSchema.parse(inputs);
  return FeedbackRequestSchema.parse({
    deliveryId: parsed.delivery_id,
    installationId: parsed.installation_id,
    repositoryId: parsed.repo_id,
    repositoryFullName: parsed.repo_full_name,
    pullNumber: parsed.pr_number,
    commentId: parsed.comment_id,
    inReplyToId: parsed.in_reply_to_id,
    userId: parsed.user.id,
    userLogin: parsed.user.login,
    signal: parsed.signal,
    reason: parsed.reason,
  });
}

/**
 * A dispatch failed; the message holds the workflow file and the HTTP status only, never the
 * token, a URL or the inputs.
 */
export class ActionsDispatchError extends Error {
  /** GitHub's HTTP status, or undefined when no answer came (timeout, network). */
  readonly status: number | undefined;
  /** The workflow file that could not be dispatched (`review.yml`, `feedback.yml`). */
  readonly workflow: string;

  constructor(status: number | undefined, workflow: string = REVIEW_DISPATCH_WORKFLOW) {
    super(
      `the ${workflow} workflow could not be dispatched (${status === undefined ? 'no answer' : `HTTP ${String(status)}`})`,
    );
    this.name = 'ActionsDispatchError';
    this.status = status;
    this.workflow = workflow;
  }
}

/** The part of Octokit's `request` the starters use, so tests can pass a fake. */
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

export interface ActionsStarterOptions {
  readonly request: DispatchRequest;
  /** `owner/name` of the repository holding the workflows. */
  readonly repository: string;
  /** Waits before the retry; tests pass a fake that doesn't wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}
/** The options of `createActionsReviewStarter` (the same for every starter). */
export type ActionsReviewStarterOptions = ActionsStarterOptions;

/** Sends one workflow's string inputs; throws `ActionsDispatchError` when it can't. */
export type WorkflowDispatcher = (inputs: Readonly<Record<string, string>>) => Promise<void>;

/**
 * Dispatches `workflow` on `main`. GitHub answers 204 once the run is queued. A 5xx or no answer
 * is retried once; any other failure throws `ActionsDispatchError`.
 */
export function createWorkflowDispatcher(
  options: ActionsStarterOptions & { readonly workflow: string },
): WorkflowDispatcher {
  const { workflow } = options;
  const [owner, repo] = options.repository.split('/');
  if (owner === undefined || repo === undefined) {
    throw new ActionsDispatchError(undefined, workflow);
  }
  const wait =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const dispatchOnce = async (inputs: Readonly<Record<string, string>>): Promise<void> => {
    let status: number | undefined;
    try {
      ({ status } = await options.request(
        'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches',
        { owner, repo, workflow_id: workflow, ref: DISPATCH_REF, inputs },
      ));
    } catch (error) {
      throw new ActionsDispatchError(statusOf(error), workflow);
    }
    // 204 No Content (200 if GitHub returns the run's details); anything else is unexpected.
    if (status !== 204 && status !== 200) throw new ActionsDispatchError(status, workflow);
  };
  return async (inputs) => {
    try {
      await dispatchOnce(inputs);
    } catch (error) {
      const retryable = error instanceof ActionsDispatchError && (error.status ?? 500) >= 500;
      if (!retryable) throw error;
      await wait(DISPATCH_RETRY_DELAY_MS);
      await dispatchOnce(inputs);
    }
  };
}

/**
 * Dispatches `review.yml` with the request as inputs; 204 counts as `started`. Actions has no
 * workflow IDs to deduplicate on, so the runner itself skips a commit already reviewed, and the
 * workflow's concurrency group runs one review per (repository, PR, head commit) at a time. On
 * `ActionsDispatchError` the receiver releases the delivery.
 */
export function createActionsReviewStarter(options: ActionsStarterOptions): ReviewStarter {
  const dispatch = createWorkflowDispatcher({ ...options, workflow: REVIEW_DISPATCH_WORKFLOW });
  return {
    async start(request: ReviewRequest): Promise<StartReviewResult> {
      await dispatch(reviewDispatchInputs(request));
      return 'started';
    },
  };
}

/**
 * Dispatches `feedback.yml` with the reply as inputs (D83); 204 counts as `started`. A second
 * run for the same reply finds it stored (keyed on the reply's ID) and only adds the reaction
 * again, which GitHub treats as idempotent; the workflow's concurrency group runs one run per
 * reply at a time. On `ActionsDispatchError` the receiver releases the delivery.
 */
export function createActionsFeedbackStarter(options: ActionsStarterOptions): FeedbackStarter {
  const dispatch = createWorkflowDispatcher({ ...options, workflow: FEEDBACK_DISPATCH_WORKFLOW });
  return {
    async start(request: FeedbackRequest): Promise<StartFeedbackResult> {
      await dispatch(feedbackDispatchInputs(request));
      return 'started';
    },
  };
}

/** The review and feedback starters for `CODEWARDEN_REVIEW_BACKEND=actions`, on one client. */
export function actionsStarters(backend: { readonly token: string; readonly repository: string }): {
  readonly reviews: ReviewStarter;
  readonly feedback: FeedbackStarter;
} {
  const options = { request: createDispatchRequest(backend.token), repository: backend.repository };
  return {
    reviews: createActionsReviewStarter(options),
    feedback: createActionsFeedbackStarter(options),
  };
}
