import { WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from '@temporalio/client';
import { reviewWorkflowId, type ReviewRequest, type ReviewStarter } from './review-request.js';

/** The workflow's type name; the worker exports a function with this name (checked in its tests). */
export const REVIEW_WORKFLOW_TYPE = 'reviewPullRequest';

/** The part of `Client.workflow` the starter uses, so tests can pass a fake. */
export interface WorkflowStarter {
  start(
    workflowType: string,
    options: {
      taskQueue: string;
      workflowId: string;
      args: [ReviewRequest];
      workflowIdReusePolicy: WorkflowIdReusePolicy;
    },
  ): Promise<unknown>;
}

/**
 * Starts `reviewPullRequest` with the workflow ID `review:<repo>:<PR>:<head sha>`. A running or
 * completed review with that ID answers `already-started`; a failed, cancelled or timed-out one
 * may be started again (`ALLOW_DUPLICATE_FAILED_ONLY`), so a redelivery can retry it.
 */
export function createTemporalReviewStarter(
  workflows: WorkflowStarter,
  taskQueue: string,
): ReviewStarter {
  return {
    async start(request) {
      try {
        await workflows.start(REVIEW_WORKFLOW_TYPE, {
          taskQueue,
          workflowId: reviewWorkflowId(request),
          args: [request],
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
        });
        return 'started';
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) return 'already-started';
        throw error;
      }
    },
  };
}
