import { Context } from '@temporalio/activity';

/**
 * Heartbeats for long activities (checkout, scan, triage): every 10 s while the work runs. The
 * workflow sets a 1-minute heartbeat timeout on them, so when the worker dies mid-activity
 * Temporal notices within a minute and retries on a live worker, instead of waiting out the
 * activity's start-to-close timeout (M4 acceptance: a killed worker's review still completes).
 */
export const HEARTBEAT_INTERVAL_MS = 10_000;

/** The current activity's heartbeat, or undefined outside an activity (unit tests). */
function currentHeartbeat(): (() => void) | undefined {
  try {
    const context = Context.current();
    return () => {
      context.heartbeat();
    };
  } catch {
    return undefined;
  }
}

export async function withHeartbeat<T>(
  work: () => Promise<T>,
  heartbeat: (() => void) | undefined = currentHeartbeat(),
  intervalMs: number = HEARTBEAT_INTERVAL_MS,
): Promise<T> {
  if (heartbeat === undefined) return work();
  heartbeat();
  const timer = setInterval(heartbeat, intervalMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}
