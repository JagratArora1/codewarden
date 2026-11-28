import {
  createDatabase,
  createPgAuditSink,
  createPgDeliveryStore,
  createPgReviewLimiter,
  loadDatabaseConfig,
} from '@codewarden/db';
import type { Env } from '@codewarden/core';
import type { ReceiverDeps } from './receiver.js';

/**
 * Delivery dedupe, audit rows and the hourly review limit in Postgres, shared by the local
 * receiver and the Vercel entry. Without `DATABASE_URL` the receiver keeps them in memory and the
 * log (undefined here).
 */
export function postgresReceiverStores(
  env: Env,
  options: { readonly reviewsPerHour: number; readonly maxConnections: number },
): Pick<ReceiverDeps, 'deliveries' | 'audit' | 'limiter'> | undefined {
  if ((env.DATABASE_URL ?? '') === '') return undefined;
  const { db } = createDatabase(loadDatabaseConfig(env).url, {
    maxConnections: options.maxConnections,
  });
  return {
    deliveries: createPgDeliveryStore(db),
    audit: createPgAuditSink(db),
    limiter: createPgReviewLimiter(db, { reviewsPerHour: options.reviewsPerHour }),
  };
}
