import { SmeeClient } from 'smee-client';
import { z } from 'zod';
import { parseEnv, type createLogger, type Env } from '@codewarden/core';

type Logger = ReturnType<typeof createLogger>;

/**
 * Development relay: GitHub → a smee.io channel → this process → the local receiver (D37).
 * GitHub's docs recommend smee.io for local development and warn against it in production.
 * Anyone holding the channel URL can read the relayed payloads, so the URL lives in `.env` and
 * is never logged; the receiver still verifies every signature, so a relayed forgery is
 * rejected. Entry point: `forward-webhooks.ts` (`npm run dev:webhooks`).
 */

/** A smee.io channel URL: `https://smee.io/<channel id>`, nothing else. */
const SMEE_CHANNEL_PATTERN = /^https:\/\/smee\.io\/[A-Za-z0-9_-]{8,64}$/;

const forwarderEnvSchema = z.object({
  CODEWARDEN_WEBHOOK_PROXY_URL: z
    .string()
    .regex(SMEE_CHANNEL_PATTERN, 'must be a smee.io channel URL (https://smee.io/<channel>)'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export interface ForwarderConfig {
  /** The smee.io channel GitHub delivers to. Treat as confidential. */
  readonly source: string;
  /** The local receiver's webhook route. Always loopback. */
  readonly target: string;
}

export function loadForwarderConfig(env: Env = process.env): ForwarderConfig {
  const parsed = parseEnv(forwarderEnvSchema, env);
  return {
    source: parsed.CODEWARDEN_WEBHOOK_PROXY_URL,
    target: `http://127.0.0.1:${parsed.PORT}/webhooks`,
  };
}

/** Replace the channel URL in a log argument, so terminal output never shows it. */
export function hideChannel(source: string, value: unknown): unknown {
  if (typeof value === 'string') return value.split(source).join('<smee channel>');
  if (value instanceof Error) return value.message.split(source).join('<smee channel>');
  return value;
}

/** Connect to the channel and forward each delivery to the local receiver until the process exits. */
export async function startWebhookRelay(config: ForwarderConfig, log: Logger): Promise<SmeeClient> {
  const format = (data: unknown[]): string =>
    data.map((item) => String(hideChannel(config.source, item))).join(' ');
  const client = new SmeeClient({
    source: config.source,
    target: config.target,
    // Query strings never matter for GitHub deliveries.
    queryForwarding: false,
    logger: {
      info: (...data: unknown[]) => {
        log.info(format(data));
      },
      error: (...data: unknown[]) => {
        log.error(format(data));
      },
    },
  });
  await client.start();
  log.info({ target: config.target }, 'relaying GitHub webhooks to the local receiver');
  return client;
}
