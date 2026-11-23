import { z } from 'zod';
import { parseEnv, type Env } from '@codewarden/core';

const githubAppEnvSchema = z.object({
  GITHUB_APP_ID: z.string().regex(/^\d+$/, 'must be the numeric App ID'),
  GITHUB_APP_PRIVATE_KEY: z
    .string()
    .transform((value) => value.replace(/\\n/g, '\n').trim())
    .refine(
      (value) =>
        /^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[\s\S]+\n-----END [A-Z ]*PRIVATE KEY-----$/.test(
          value,
        ),
      {
        message: 'must be a PEM private key (literal \\n escapes are accepted)',
      },
    ),
  GITHUB_WEBHOOK_SECRET: z.string().min(32, 'must be at least 32 characters of random data'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TEMPORAL_ADDRESS: z.string().min(1).default('localhost:7233'),
  TEMPORAL_NAMESPACE: z.string().min(1).default('default'),
  TEMPORAL_TASK_QUEUE: z.string().min(1).default('codewarden-review'),
});

export interface GitHubAppConfig {
  readonly appId: string;
  readonly privateKey: string;
  readonly webhookSecret: string;
  readonly port: number;
  readonly temporal: {
    readonly address: string;
    readonly namespace: string;
    readonly taskQueue: string;
  };
}

/**
 * Load the full GitHub App configuration. Strict: all three App credentials are required, so
 * the signature-verifying webhook route can never start with a missing or weak secret.
 */
export function loadGitHubAppConfig(env: Env = process.env): GitHubAppConfig {
  const parsed = parseEnv(githubAppEnvSchema, env);
  return {
    appId: parsed.GITHUB_APP_ID,
    privateKey: parsed.GITHUB_APP_PRIVATE_KEY,
    webhookSecret: parsed.GITHUB_WEBHOOK_SECRET,
    port: parsed.PORT,
    temporal: {
      address: parsed.TEMPORAL_ADDRESS,
      namespace: parsed.TEMPORAL_NAMESPACE,
      taskQueue: parsed.TEMPORAL_TASK_QUEUE,
    },
  };
}

/** The App credentials. Webhooks are served only when all three are set and valid. */
export const GITHUB_APP_CREDENTIAL_VARS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_WEBHOOK_SECRET',
] as const;

/**
 * What the webhook receiver serves.
 * - `not-configured`: none of the App credentials is set (the deployment before the App is
 *   registered). Health checks pass; the webhook route answers 503.
 * - `configured`: every credential is set and valid; webhooks are signature-verified.
 */
export type ReceiverConfig =
  | { readonly webhooks: 'not-configured' }
  | { readonly webhooks: 'configured'; readonly app: GitHubAppConfig };

/**
 * Load the receiver configuration. With no App credentials at all, the receiver starts with
 * webhooks switched off. As soon as any credential is present, the strict loader runs, so a
 * partial or invalid setup throws a `ConfigError` (variable names only) instead of serving
 * webhooks half-configured. There is no way to serve webhooks without signature verification.
 */
export function loadReceiverConfig(env: Env = process.env): ReceiverConfig {
  const anyCredentialSet = GITHUB_APP_CREDENTIAL_VARS.some((name) => {
    const value = env[name];
    return value !== undefined && value !== '';
  });
  if (!anyCredentialSet) return { webhooks: 'not-configured' };
  return { webhooks: 'configured', app: loadGitHubAppConfig(env) };
}
