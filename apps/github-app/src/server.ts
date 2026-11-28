import { Hono } from 'hono';
import { createLogger, loadCoreConfig } from '@codewarden/core';
import { actionsStarters } from './actions-dispatch.js';
import { loadReceiverConfig } from './config.js';
import { createReceiver, type ReceiverDeps } from './receiver.js';
import { postgresReceiverStores } from './receiver-stores.js';

/**
 * Deployment entry point. Vercel's Hono preset serves the default export of `dist/server.js`
 * (the project's output directory is `dist`) as a single function; the preset finds this file
 * by its `hono` import. Configuration is read once per cold start: with no App credentials,
 * health checks pass and webhooks answer 503; a partial or invalid setup throws a
 * `ConfigError` here, so the deployment fails closed instead of serving webhooks.
 *
 * Hosted mode (D80, D83): with `CODEWARDEN_REVIEW_BACKEND=actions`, a verified review request
 * dispatches the `review.yml` workflow and a `/codewarden fp|tp` reply the `feedback.yml`
 * workflow, each answered 202; with the default `temporal` backend there is no queue here, so
 * both get 503 as before. With `DATABASE_URL` (Neon's pooled connection string), deliveries are
 * deduped, rate-limited and audited in Postgres, on one connection per function instance.
 */
const config = loadReceiverConfig();
const log = createLogger({ name: 'codewarden-receiver' });

const deps: ReceiverDeps = {
  log,
  ...postgresReceiverStores(process.env, {
    reviewsPerHour: loadCoreConfig().limits.reviewsPerHour,
    maxConnections: 1,
  }),
  ...(config.webhooks === 'configured' && config.app.reviewBackend.kind === 'actions'
    ? actionsStarters(config.app.reviewBackend)
    : {}),
};

const app = new Hono();
app.route('/', createReceiver(config, deps));

export default app;
