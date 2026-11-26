import { serve } from '@hono/node-server';
import { Client, Connection } from '@temporalio/client';
import { createLogger, loadCoreConfig } from '@codewarden/core';
import {
  createDatabase,
  createPgAuditSink,
  createPgDeliveryStore,
  createPgReviewLimiter,
  loadDatabaseConfig,
} from '@codewarden/db';
import { loadReceiverConfig, loadReceiverPort } from './config.js';
import { createReceiver, type ReceiverDeps } from './receiver.js';
import { createTemporalFeedbackStarter, createTemporalReviewStarter } from './temporal-starter.js';

/**
 * Local entry point (`npm run dev:receiver`): the same receiver as the Vercel deployment, served
 * by Node for the trial on Jagrat's PC (D37), with GitHub's deliveries relayed from smee.io by
 * `npm run dev:webhooks`. It listens on 127.0.0.1 only, so the relay is the only way in.
 *
 * Reviews start on the Temporal server in `TEMPORAL_ADDRESS` (connected on first use, so the
 * receiver starts even while Temporal is down; deliveries then get 500 and are released). With
 * `DATABASE_URL` set (run `npm run db:migrate` first), deliveries are deduped and audit entries
 * written in Postgres; without it, both stay in memory and the log.
 */
const config = loadReceiverConfig();
const port = loadReceiverPort();
const log = createLogger({ name: 'codewarden-receiver' });
const { reviewsPerHour } = loadCoreConfig().limits;

const database =
  (process.env.DATABASE_URL ?? '') === ''
    ? undefined
    : createDatabase(loadDatabaseConfig().url, { maxConnections: 2 });

const deps: ReceiverDeps = {
  log,
  ...(database === undefined
    ? {}
    : {
        deliveries: createPgDeliveryStore(database.db),
        audit: createPgAuditSink(database.db),
        limiter: createPgReviewLimiter(database.db, { reviewsPerHour }),
      }),
  ...(config.webhooks === 'configured' ? temporalStarters(config.app.temporal) : {}),
};

/** Review and feedback workflows on one lazily connected Temporal client. */
function temporalStarters(temporal: {
  readonly address: string;
  readonly namespace: string;
  readonly taskQueue: string;
}): Pick<ReceiverDeps, 'reviews' | 'feedback'> {
  const { workflow } = new Client({
    connection: Connection.lazy({ address: temporal.address }),
    namespace: temporal.namespace,
  });
  return {
    reviews: createTemporalReviewStarter(workflow, temporal.taskQueue),
    feedback: createTemporalFeedbackStarter(workflow, temporal.taskQueue),
  };
}

serve({ fetch: createReceiver(config, deps).fetch, hostname: '127.0.0.1', port }, (info) => {
  log.info(
    {
      port: info.port,
      webhooks: config.webhooks,
      storage: database === undefined ? 'memory' : 'postgres',
    },
    'local webhook receiver listening',
  );
});
