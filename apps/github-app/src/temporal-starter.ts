import { WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';
import { NamespaceNotFoundError } from '@temporalio/common';
import {
  feedbackWorkflowId,
  type FeedbackRequest,
  type FeedbackStarter,
} from './feedback-request.js';
import { reviewWorkflowId, type ReviewRequest, type ReviewStarter } from './review-request.js';

/** The workflow's type name; the worker exports a function with this name (checked in its tests). */
export const REVIEW_WORKFLOW_TYPE = 'reviewPullRequest';
/** The feedback workflow's type name (task 7.1); the worker exports it too. */
export const FEEDBACK_WORKFLOW_TYPE = 'recordFeedback';

/** The part of `Client.workflow` the starter uses, so tests can pass a fake. */
export interface WorkflowStarter {
  start(
    workflowType: string,
    options: {
      taskQueue: string;
      workflowId: string;
      args: [ReviewRequest] | [FeedbackRequest];
      workflowIdReusePolicy: WorkflowIdReusePolicy;
    },
  ): Promise<unknown>;
}

/** Waits between attempts; tests pass a fake that doesn't wait. */
export type Sleep = (ms: number) => Promise<void>;

const sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Delays before the second and third attempt. A freshly started Temporal (the compose dev server
 * after a Docker restart) can answer NamespaceNotFound for a moment; on 2026-11-27 two trial
 * reviews were lost that way, because GitHub does not redeliver a failed webhook (D75). Three
 * seconds at most keeps the receiver's path short.
 */
export const NAMESPACE_RETRY_DELAYS_MS = [1000, 2000] as const;

/** Runs `start`, retrying only a NamespaceNotFoundError, after the given delays. */
async function startRetryingNamespace<T>(start: () => Promise<T>, wait: Sleep): Promise<T> {
  for (const delay of NAMESPACE_RETRY_DELAYS_MS) {
    try {
      return await start();
    } catch (error) {
      if (!(error instanceof NamespaceNotFoundError)) throw error;
      await wait(delay);
    }
  }
  return start();
}

/**
 * Starts `reviewPullRequest` with the workflow ID `review:<repo>:<PR>:<head sha>`. A running or
 * completed review with that ID answers `already-started`; a failed, cancelled or timed-out one
 * may be started again (`ALLOW_DUPLICATE_FAILED_ONLY`), so a redelivery can retry it.
 */
export function createTemporalReviewStarter(
  workflows: WorkflowStarter,
  taskQueue: string,
  wait: Sleep = sleep,
): ReviewStarter {
  return {
    async start(request) {
      try {
        await startRetryingNamespace(
          () =>
            workflows.start(REVIEW_WORKFLOW_TYPE, {
              taskQueue,
              workflowId: reviewWorkflowId(request),
              args: [request],
              workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
            }),
          wait,
        );
        return 'started';
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) return 'already-started';
        throw error;
      }
    },
  };
}

/**
 * Starts `recordFeedback` with the workflow ID `feedback:<repo>:<reply comment>`. A running or
 * completed one answers `already-started`, so a redelivered reply is recorded once.
 */
export function createTemporalFeedbackStarter(
  workflows: WorkflowStarter,
  taskQueue: string,
  wait: Sleep = sleep,
): FeedbackStarter {
  return {
    async start(request) {
      try {
        await startRetryingNamespace(
          () =>
            workflows.start(FEEDBACK_WORKFLOW_TYPE, {
              taskQueue,
              workflowId: feedbackWorkflowId(request),
              args: [request],
              workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
            }),
          wait,
        );
        return 'started';
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) return 'already-started';
        throw error;
      }
    },
  };
}
