import { Hono } from 'hono';
import { loadReceiverConfig } from './config.js';
import { createReceiver } from './receiver.js';

/**
 * Deployment entry point. Vercel's Hono preset serves the default export of `dist/server.js`
 * (the project's output directory is `dist`) as a single function; the preset finds this file
 * by its `hono` import. Configuration is read once per cold start: with no App credentials,
 * health checks pass and webhooks answer 503; a partial or invalid setup throws a
 * `ConfigError` here, so the deployment fails closed instead of serving webhooks.
 */
const app = new Hono();
app.route('/', createReceiver(loadReceiverConfig()));

export default app;
