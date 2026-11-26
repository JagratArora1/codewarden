import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';

/** The reaction-polling workflow's type name and its single, fixed workflow ID (task 7.2). */
export const REACTION_POLL_WORKFLOW_TYPE = 'pollFeedbackReactions';
export const REACTION_POLL_WORKFLOW_ID = 'feedback-reactions';
/** Hourly, at a minute away from the hour. */
export const REACTION_POLL_CRON = '23 * * * *';
/** Reactions are read on PRs reviewed in the last 14 days. */
export const REACTION_POLL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** The part of `Client.workflow` this needs, so tests can pass a fake. */
export interface CronStarter {
  start(
    workflowType: string,
    options: {
      taskQueue: string;
      workflowId: string;
      cronSchedule: string;
      args: [];
    },
  ): Promise<unknown>;
}

/**
 * Starts the hourly reaction poll unless it already runs. A Temporal cron workflow keeps its
 * schedule across worker restarts, so the worker calls this once on start.
 */
export async function ensureReactionPolling(
  workflows: CronStarter,
  taskQueue: string,
): Promise<'started' | 'already-running'> {
  try {
    await workflows.start(REACTION_POLL_WORKFLOW_TYPE, {
      taskQueue,
      workflowId: REACTION_POLL_WORKFLOW_ID,
      cronSchedule: REACTION_POLL_CRON,
      args: [],
    });
    return 'started';
  } catch (error) {
    if (error instanceof WorkflowExecutionAlreadyStartedError) return 'already-running';
    throw error;
  }
}
