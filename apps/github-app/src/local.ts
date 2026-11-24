import { serve } from '@hono/node-server';
import { createLogger } from '@codewarden/core';
import {
  createDatabase,
  createPgAuditSink,
  createPgDeliveryStore,
  loadDatabaseConfig,
} from '@codewarden/db';
import { loadReceiverConfig, loadReceiverPort } from './config.js';
import { createReceiver, type ReceiverDeps } from './receiver.js';

/**
 * Local entry point (`npm run dev:receiver`): the same receiver as the Vercel deployment, served
 * by Node for the trial on Jagrat's PC (D37), with GitHub's deliveries relayed from smee.io by
 * `npm run dev:webhooks`. It listens on 127.0.0.1 only, so the relay is the only way in.
 *
 * With `DATABASE_URL` set (run `npm run db:migrate` first), deliveries are deduped and audit
 * entries written in Postgres; without it, both stay in memory and the log.
 */
const config = loadReceiverConfig();
const port = loadReceiverPort();
const log = createLogger({ name: 'codewarden-receiver' });

const database =
  (process.env.DATABASE_URL ?? '') === ''
    ? undefined
    : createDatabase(loadDatabaseConfig().url, { maxConnections: 2 });
const deps: ReceiverDeps =
  database === undefined
    ? { log }
    : {
        log,
        deliveries: createPgDeliveryStore(database.db),
        audit: createPgAuditSink(database.db),
      };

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
