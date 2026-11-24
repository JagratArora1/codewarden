import { eq, lt } from 'drizzle-orm';
import type { Db } from './client.js';
import { auditLog, webhookDeliveries, type AuditDetails } from './schema.js';

/**
 * Postgres implementations of the receiver's `DeliveryStore` and `AuditSink` (D47). They match
 * those interfaces structurally, so this package doesn't depend on the GitHub App.
 */
export function createPgDeliveryStore(db: Db) {
  return {
    async claim(deliveryId: string): Promise<boolean> {
      const rows = await db
        .insert(webhookDeliveries)
        .values({ deliveryId })
        .onConflictDoNothing()
        .returning({ deliveryId: webhookDeliveries.deliveryId });
      return rows.length === 1;
    },
    async release(deliveryId: string): Promise<void> {
      await db.delete(webhookDeliveries).where(eq(webhookDeliveries.deliveryId, deliveryId));
    },
  };
}

/** Forgets deliveries received before `before`; returns how many. */
export async function pruneDeliveries(db: Db, before: Date): Promise<number> {
  const rows = await db
    .delete(webhookDeliveries)
    .where(lt(webhookDeliveries.receivedAt, before))
    .returning({ deliveryId: webhookDeliveries.deliveryId });
  return rows.length;
}

export interface AuditRecord {
  readonly actor: string;
  readonly action: string;
  readonly installationId?: number;
  readonly target?: string;
  readonly requestId?: string;
  readonly details: AuditDetails;
}

/** Appends to `audit_log`, which accepts inserts only (migration 0001). */
export function createPgAuditSink(db: Db) {
  return {
    async record(entry: AuditRecord): Promise<void> {
      await db.insert(auditLog).values({
        actor: entry.actor,
        action: entry.action,
        installationId: entry.installationId ?? null,
        target: entry.target ?? null,
        requestId: entry.requestId ?? null,
        details: entry.details,
      });
    },
  };
}
