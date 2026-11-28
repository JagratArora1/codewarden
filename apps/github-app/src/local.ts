import { serve } from '@hono/node-server';
import { Client, Connection } from '@temporalio/client';
import { createLogger, loadCoreConfig } from '@codewarden/core';
import { actionsReviewStarter } from './actions-dispatch.js';
import { loadReceiverConfig, loadReceiverPort } from './config.js';
import { createReceiver, type ReceiverDeps } from './receiver.js';
import { postgresReceiverStores } from './receiver-stores.js';
import { createTemporalFeedbackStarter, createTemporalReviewStarter } from './temporal-starter.js';

/**
 * Local entry point (`npm run dev:receiver`): the same receiver as the Vercel deployment, served
 * by Node for the trial on Jagrat's PC (D37), with GitHub's deliveries relayed from smee.io by
 * `npm run dev:webhooks`. It listens on 127.0.0.1 only, so the relay is the only way in.
 *
 * Reviews start on the Temporal server in `TEMPORAL_ADDRESS` (connected on first use, so the
 * receiver starts even while Temporal is down; deliveries then get 500 and are released), or,
 * with `CODEWARDEN_REVIEW_BACKEND=actions`, through the `review.yml` workflow dispatch (D80). With
 * `DATABASE_URL` set (run `npm run db:migrate` first), deliveries are deduped and audit entries
 * written in Postgres; without it, both stay in memory and the log.
 */
const config = loadReceiverConfig();
const port = loadReceiverPort();
const log = createLogger({ name: 'codewarden-receiver' });
const { reviewsPerHour } = loadCoreConfig().limits;

const stores = postgresReceiverStores(process.env, { reviewsPerHour, maxConnections: 2 });

const deps: ReceiverDeps = {
  log,
  ...stores,
  ...(config.webhooks !== 'configured'
    ? {}
    : config.app.reviewBackend.kind === 'actions'
      ? // Feedback replies have no Actions workflow yet: they get 503 in this mode (D80).
        { reviews: actionsReviewStarter(config.app.reviewBackend) }
      : temporalStarters(config.app.temporal)),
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
      backend: config.webhooks === 'configured' ? config.app.reviewBackend.kind : null,
      storage: stores === undefined ? 'memory' : 'postgres',
    },
    'local webhook receiver listening',
  );
});
