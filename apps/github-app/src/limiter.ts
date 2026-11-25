/**
 * Per-installation review rate limit (task 4.8): at most N reviews started per installation per
 * rolling hour. Over the limit the delivery is acknowledged, audited and not reviewed.
 */
export interface ReviewLimiter {
  /** Whether another review may start for this GitHub installation now. */
  allow(installationId: number): Promise<boolean>;
  /** Called after a review was started (the Postgres limiter counts audit rows instead). */
  recordStart(installationId: number): Promise<void>;
}

const HOUR_MS = 60 * 60 * 1000;

/** In-process limiter for the receiver without a database and for tests. */
export function createMemoryReviewLimiter(
  reviewsPerHour: number,
  now: () => number = Date.now,
): ReviewLimiter {
  const starts = new Map<number, number[]>();
  const recent = (installationId: number): number[] => {
    const since = now() - HOUR_MS;
    const kept = (starts.get(installationId) ?? []).filter((at) => at > since);
    starts.set(installationId, kept);
    return kept;
  };
  return {
    allow: (installationId) => Promise.resolve(recent(installationId).length < reviewsPerHour),
    recordStart(installationId) {
      recent(installationId).push(now());
      return Promise.resolve();
    },
  };
}
