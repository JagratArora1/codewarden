import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { GitHubAppConfig } from './config.js';
import { createReceiver } from './receiver.js';

const WEBHOOK_SECRET = 'test-webhook-secret-0123456789abcdef';
const PRIVATE_KEY_MARKER = 'private-key-placeholder-not-used-by-the-receiver';

const appConfig: GitHubAppConfig = {
  appId: '123456',
  privateKey: PRIVATE_KEY_MARKER,
  webhookSecret: WEBHOOK_SECRET,
  port: 3000,
  temporal: { address: 'localhost:7233', namespace: 'default', taskQueue: 'codewarden-review' },
};

const unconfigured = createReceiver({ webhooks: 'not-configured' });
const configured = createReceiver({ webhooks: 'configured', app: appConfig });

const payload = JSON.stringify({ action: 'opened', number: 7, pull_request: { draft: false } });
const sign = (body: string, secret = WEBHOOK_SECRET): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

function deliver(
  app: ReturnType<typeof createReceiver>,
  body: string,
  signature?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-github-event': 'pull_request',
    'x-github-delivery': '00000000-0000-0000-0000-000000000001',
  };
  if (signature !== undefined) headers['x-hub-signature-256'] = signature;
  return Promise.resolve(app.request('/webhooks', { method: 'POST', body, headers }));
}

describe('GET /healthz', () => {
  it('is healthy with no secrets at all and reports webhooks as not configured', async () => {
    const res = await unconfigured.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', webhooks: 'not configured' });
  });

  it('reports configured webhooks without echoing any configuration value', async () => {
    const res = await configured.request('/healthz');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ status: 'ok', webhooks: 'configured' });
    expect(text).not.toContain(WEBHOOK_SECRET);
    expect(text).not.toContain(appConfig.appId);
  });
});

describe('GET /', () => {
  it('says the service is in development', async () => {
    const res = await unconfigured.request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('in development');
  });
});

describe('POST /webhooks', () => {
  it('answers 503 until the App credentials are set, even for a signed request', async () => {
    const res = await deliver(unconfigured, payload, sign(payload));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'webhooks are not configured' });
  });

  it('passes a valid signature over the raw body (501 until PLAN task 4.2)', async () => {
    const res = await deliver(configured, payload, sign(payload));
    expect(res.status).toBe(501);
  });

  it('rejects a delivery with no signature', async () => {
    const res = await deliver(configured, payload);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'invalid signature' });
  });

  it('rejects a forged signature', async () => {
    const res = await deliver(configured, payload, sign(payload, 'attacker-chosen-secret'));
    expect(res.status).toBe(401);
  });

  it('rejects a body changed after signing', async () => {
    const tampered = payload.replace('"draft":false', '"draft":true');
    const res = await deliver(configured, tampered, sign(payload));
    expect(res.status).toBe(401);
  });

  it('never echoes secrets or the payload in any response', async () => {
    const responses = await Promise.all([
      deliver(configured, payload, sign(payload)),
      deliver(configured, payload, 'sha256=bad'),
      deliver(unconfigured, payload, sign(payload)),
    ]);
    for (const res of responses) {
      const text = await res.text();
      expect(text).not.toContain(WEBHOOK_SECRET);
      expect(text).not.toContain(PRIVATE_KEY_MARKER);
      expect(text).not.toContain('pull_request');
    }
  });
});
