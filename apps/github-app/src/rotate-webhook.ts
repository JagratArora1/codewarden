import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { loadGitHubAppConfig } from './config.js';
import { RegistrationError, setEnvValues } from './register-app.js';

/**
 * Renewing the App's webhook secret and smee.io channel in one step, for example after a
 * suspected leak (docs/GITHUB_APP.md "If something leaks"). GitHub's `PATCH /app/hook/config`
 * (authenticated with the App's JWT) points the App at a new channel with a new secret; the same
 * values then replace the old ones in `.env`. Nothing secret is printed. The private key itself
 * can only be renewed in the App's settings page.
 */

const SMEE_CHANNEL = /^https:\/\/smee\.io\/[A-Za-z0-9_-]{8,64}$/u;

export interface HookConfig {
  readonly url: string;
  readonly secret: string;
}

export interface RotateWebhookOptions {
  readonly envPath: string;
  readonly createChannel: () => Promise<string>;
  /** Updates the App's webhook (`PATCH /app/hook/config`) with the App's own credentials. */
  readonly updateHook: (
    credentials: { appId: string; privateKey: string },
    config: HookConfig,
  ) => Promise<void>;
  readonly print: (line: string) => void;
}

/** The request function of an App-authenticated Octokit (`octokit.request`). */
export type HookRequest = (route: string, parameters: Record<string, unknown>) => Promise<unknown>;

/**
 * `PATCH /app/hook/config`. The body goes in `data`: Octokit reads a top-level `url` parameter as
 * the request URL, which would aim the request (and the secret) at the new channel instead.
 */
export async function patchHookConfig(request: HookRequest, config: HookConfig): Promise<void> {
  // The response may echo the secret; it is discarded unread.
  await request('PATCH /app/hook/config', {
    data: { url: config.url, secret: config.secret, content_type: 'json', insecure_ssl: '0' },
  });
}

/**
 * Writes the new `.env` to a side file first, updates GitHub, then replaces `.env`. If GitHub
 * refuses, `.env` is untouched and the old secret and channel keep working.
 */
export async function rotateWebhook(options: RotateWebhookOptions): Promise<void> {
  const text = await readFile(options.envPath, 'utf8');
  const app = loadGitHubAppConfig(parseEnv(text));
  const url = await options.createChannel();
  if (!SMEE_CHANNEL.test(url)) throw new RegistrationError('smee.io returned no channel URL');
  const secret = randomBytes(32).toString('hex');

  const pending = `${options.envPath}.rotating`;
  await writeFile(
    pending,
    setEnvValues(text, { GITHUB_WEBHOOK_SECRET: secret, CODEWARDEN_WEBHOOK_PROXY_URL: url }),
    { encoding: 'utf8', mode: 0o600 },
  );
  try {
    await options.updateHook({ appId: app.appId, privateKey: app.privateKey }, { url, secret });
  } catch (error) {
    await rm(pending, { force: true });
    throw error;
  }
  await rename(pending, options.envPath);
  options.print('The App now delivers to a new smee.io channel, signed with a new webhook secret.');
  options.print(
    '.env holds both (GITHUB_WEBHOOK_SECRET, CODEWARDEN_WEBHOOK_PROXY_URL; values not printed).',
  );
  options.print(
    'Restart npm run dev:receiver and npm run dev:webhooks, and update your password manager.',
  );
}
