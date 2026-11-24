import { createLogger } from '@codewarden/core';
import { loadForwarderConfig, startWebhookRelay } from './webhook-relay.js';

/**
 * Development entry point (`npm run dev:webhooks`): relay GitHub App webhooks from the smee.io
 * channel in `CODEWARDEN_WEBHOOK_PROXY_URL` to the local receiver on `PORT` (D37). Never used in
 * a hosted deployment.
 */
await startWebhookRelay(loadForwarderConfig(), createLogger({ name: 'codewarden-webhook-relay' }));
