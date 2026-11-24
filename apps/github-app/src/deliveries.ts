/**
 * Webhook delivery dedupe on `X-GitHub-Delivery`. A redelivery (GitHub's "Redeliver" button, or a
 * relay retry) is answered without acting twice. The workflow ID is the real guarantee against a
 * duplicate review; this store keeps redeliveries from repeating audit rows and Temporal calls.
 */
export interface DeliveryStore {
  /** Records the delivery. Resolves false if it was already recorded (a redelivery). */
  claim(deliveryId: string): Promise<boolean>;
  /** Forgets a claim whose handling failed, so a redelivery of it is handled again. */
  release(deliveryId: string): Promise<void>;
}

export interface MemoryDeliveryStoreOptions {
  /** Oldest claims are dropped beyond this many. Default 10,000. */
  readonly maxEntries?: number;
  /** Claims older than this are forgotten. Default 24 hours. */
  readonly ttlMs?: number;
  readonly now?: () => number;
}

/**
 * An in-process store for the local receiver and tests. On Vercel each function instance has its
 * own memory, so there it only catches redeliveries that reach the same instance; the Postgres
 * store from PLAN.md task 4.3 replaces it.
 */
export function createMemoryDeliveryStore(options: MemoryDeliveryStoreOptions = {}): DeliveryStore {
  const maxEntries = options.maxEntries ?? 10_000;
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
  const now = options.now ?? Date.now;
  // Insertion order is claim order, so expired and oldest entries are always at the front.
  const claimedAt = new Map<string, number>();

  return {
    claim(deliveryId) {
      const at = now();
      for (const [id, time] of claimedAt) {
        if (at - time < ttlMs) break;
        claimedAt.delete(id);
      }
      if (claimedAt.has(deliveryId)) return Promise.resolve(false);
      // Make room only for a new entry, so checking a duplicate never evicts anything.
      for (const id of claimedAt.keys()) {
        if (claimedAt.size < maxEntries) break;
        claimedAt.delete(id);
      }
      claimedAt.set(deliveryId, at);
      return Promise.resolve(true);
    },
    release(deliveryId) {
      claimedAt.delete(deliveryId);
      return Promise.resolve();
    },
  };
}
