import { serve } from '@hono/node-server';
import { createLogger } from '@codewarden/core';
import { loadReceiverConfig, loadReceiverPort } from './config.js';
import { createReceiver } from './receiver.js';

/**
 * Local entry point (`npm run dev:receiver`): the same receiver as the Vercel deployment, served
 * by Node for the trial on Jagrat's PC (D37), with GitHub's deliveries relayed from smee.io by
 * `npm run dev:webhooks`. It listens on 127.0.0.1 only, so the relay is the only way in.
 */
const config = loadReceiverConfig();
const port = loadReceiverPort();
const log = createLogger({ name: 'codewarden-receiver' });

serve({ fetch: createReceiver(config, { log }).fetch, hostname: '127.0.0.1', port }, (info) => {
  log.info({ port: info.port, webhooks: config.webhooks }, 'local webhook receiver listening');
});
