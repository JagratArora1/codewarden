import { Hono } from 'hono';
import type { ReceiverConfig } from './config.js';
import { verifyWebhookSignature } from './signature.js';

const ABOUT =
  'codewarden GitHub App webhook receiver (in development). ' +
  'Pull request reviews are not live yet. Health check: /healthz\n';

/**
 * The webhook receiver's HTTP routes. Responses carry fixed messages only: never configuration
 * values, environment values, request contents or error details.
 *
 * - `GET /`: what this service is.
 * - `GET /healthz`: liveness, plus whether webhooks are configured. Needs no secrets.
 * - `POST /webhooks`: 503 until the App credentials are set; once they are, every request must
 *   carry a valid `X-Hub-Signature-256` over the raw body or it gets 401.
 *
 * Delivery dedupe, the 202 acknowledgement and starting the Temporal workflow arrive with
 * PLAN.md task 4.2; until then a verified delivery gets 501.
 */
export function createReceiver(config: ReceiverConfig): Hono {
  const app = new Hono();

  app.get('/', (c) => c.text(ABOUT));

  app.get('/healthz', (c) =>
    c.json({
      status: 'ok',
      webhooks: config.webhooks === 'configured' ? 'configured' : 'not configured',
    }),
  );

  app.post('/webhooks', async (c) => {
    if (config.webhooks === 'not-configured') {
      return c.json({ error: 'webhooks are not configured' }, 503);
    }
    // Verify on the exact bytes received, before anything parses the body.
    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    const signature = c.req.header('x-hub-signature-256');
    if (!verifyWebhookSignature(config.app.webhookSecret, rawBody, signature)) {
      return c.json({ error: 'invalid signature' }, 401);
    }
    return c.json({ error: 'review pipeline not implemented yet' }, 501);
  });

  return app;
}
