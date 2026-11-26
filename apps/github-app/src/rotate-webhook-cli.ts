import { resolve } from 'node:path';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/core';
import { SmeeClient } from 'smee-client';
import { ConfigError } from '@codewarden/core';
import { RegistrationError } from './register-app.js';
import { patchHookConfig, rotateWebhook } from './rotate-webhook.js';

/**
 * `npm run app:rotate-webhook`: renew the App's webhook secret and smee.io channel (run from the
 * repo root; reads and rewrites `.env`). Prints no secret. The private key is renewed in the
 * App's settings page (docs/GITHUB_APP.md "If something leaks").
 */
const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

try {
  await rotateWebhook({
    envPath: resolve('.env'),
    createChannel: () => SmeeClient.createChannel(),
    updateHook: async ({ appId, privateKey }, { url, secret }) => {
      const app = new Octokit({
        authStrategy: createAppAuth,
        auth: { appId, privateKey },
        userAgent: 'codewarden',
      });
      await patchHookConfig((route, parameters) => app.request(route, parameters), { url, secret });
    },
    print,
  });
} catch (error) {
  // Octokit's errors also carry the request (with the secret), so only the status and GitHub's
  // own message are shown; other errors (network, key parsing) show their name and message.
  const github = error as { status?: unknown; response?: { data?: { message?: unknown } } };
  const describe = (value: unknown): string =>
    value instanceof Error ? `${value.name}: ${value.message}` : 'unknown error';
  const reason =
    error instanceof RegistrationError || error instanceof ConfigError
      ? error.message
      : typeof github.status === 'number'
        ? `GitHub answered ${String(github.status)}: ${typeof github.response?.data?.message === 'string' ? github.response.data.message : 'no message'}`
        : [
            describe(error),
            ...(error instanceof Error && error.cause ? [describe(error.cause)] : []),
          ].join(' (cause ') + (error instanceof Error && error.cause ? ')' : '');
  print(`codewarden app:rotate-webhook: ${reason}; .env is unchanged`);
  process.exitCode = 1;
}
