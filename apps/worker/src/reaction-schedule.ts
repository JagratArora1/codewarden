import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import type { ReviewBackendKind } from '@codewarden/github-app';

export { REACTION_POLL_WINDOW_MS } from './reactions.js';

/** The reaction-polling workflow's type name and its single, fixed workflow ID (task 7.2). */
export const REACTION_POLL_WORKFLOW_TYPE = 'pollFeedbackReactions';
export const REACTION_POLL_WORKFLOW_ID = 'feedback-reactions';
/** Hourly, at a minute away from the hour. */
export const REACTION_POLL_CRON = '23 * * * *';

/**
 * Where the hourly reaction poll runs (D83):
 * - `temporal-cron`: this worker, as a Temporal cron workflow (needs `DATABASE_URL`);
 * - `actions`: hosted mode (`CODEWARDEN_REVIEW_BACKEND=actions`), where `reactions.yml` polls
 *   Neon on a GitHub Actions schedule, so the worker neither starts the cron nor polls;
 * - `off`: no database to read reviews from or store reactions in.
 */
export type ReactionPollingMode = 'temporal-cron' | 'actions' | 'off';

export function reactionPollingMode(
  backend: ReviewBackendKind,
  hasDatabase: boolean,
): ReactionPollingMode {
  if (backend === 'actions') return 'actions';
  return hasDatabase ? 'temporal-cron' : 'off';
}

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
