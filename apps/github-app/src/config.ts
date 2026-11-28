import { z } from 'zod';
import { parseEnv, type Env } from '@codewarden/core';

const portSchema = z.coerce.number().int().min(1).max(65535).default(3000);

/**
 * Where a verified review request goes (D80): `temporal` starts the `reviewPullRequest` workflow
 * (the trial on Jagrat's PC); `actions` dispatches the `review.yml` GitHub Actions workflow (the
 * hosted mode, which works while the PC is off).
 */
export const REVIEW_BACKENDS = ['temporal', 'actions'] as const;
export type ReviewBackendKind = (typeof REVIEW_BACKENDS)[number];

/** A GitHub token: fine-grained (`github_pat_`) or classic; never logged or echoed. */
const dispatchTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_]{20,255}$/u, 'must be a GitHub personal access token');
/** `owner/name` of the repository that holds `review.yml` (codewarden itself). */
const dispatchRepoSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/u,
    'must be owner/name of the repository holding review.yml',
  );

const appCredentialFields = {
  GITHUB_APP_ID: z.string().regex(/^\d+$/, 'must be the numeric App ID'),
  GITHUB_APP_PRIVATE_KEY: z
    .string()
    // Accepts a multi-line value (a double-quoted .env value), one line with literal `\n`
    // escapes, and Windows line endings.
    .transform((value) => value.replace(/\\n/g, '\n').replace(/\r/g, '').trim())
    .refine(
      (value) =>
        /^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[\s\S]+\n-----END [A-Z ]*PRIVATE KEY-----$/.test(
          value,
        ),
      {
        message: 'must be a PEM private key (multi-line, or one line with literal \\n escapes)',
      },
    ),
};

const githubAppEnvSchema = z
  .object({
    ...appCredentialFields,
    GITHUB_WEBHOOK_SECRET: z.string().min(32, 'must be at least 32 characters of random data'),
    PORT: portSchema,
    TEMPORAL_ADDRESS: z.string().min(1).default('localhost:7233'),
    TEMPORAL_NAMESPACE: z.string().min(1).default('default'),
    TEMPORAL_TASK_QUEUE: z.string().min(1).default('codewarden-review'),
    CODEWARDEN_REVIEW_BACKEND: z.enum(REVIEW_BACKENDS).default('temporal'),
    CODEWARDEN_DISPATCH_TOKEN: dispatchTokenSchema.optional(),
    CODEWARDEN_DISPATCH_REPO: dispatchRepoSchema.optional(),
  })
  .superRefine((env, ctx) => {
    if (env.CODEWARDEN_REVIEW_BACKEND !== 'actions') return;
    for (const name of ['CODEWARDEN_DISPATCH_TOKEN', 'CODEWARDEN_DISPATCH_REPO'] as const) {
      if (env[name] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'is required when CODEWARDEN_REVIEW_BACKEND=actions',
        });
      }
    }
  });

/**
 * How reviews start. `actions` carries the dispatch token (Actions read and write on the
 * codewarden repository only); the App itself gets no new permission (D80).
 */
export type ReviewBackend =
  | { readonly kind: 'temporal' }
  | { readonly kind: 'actions'; readonly token: string; readonly repository: string };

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
  /** Default `temporal`, so the trial on the PC is unchanged. */
  readonly reviewBackend: ReviewBackend;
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
    reviewBackend:
      parsed.CODEWARDEN_REVIEW_BACKEND === 'actions' &&
      parsed.CODEWARDEN_DISPATCH_TOKEN !== undefined &&
      parsed.CODEWARDEN_DISPATCH_REPO !== undefined
        ? {
            kind: 'actions',
            token: parsed.CODEWARDEN_DISPATCH_TOKEN,
            repository: parsed.CODEWARDEN_DISPATCH_REPO,
          }
        : { kind: 'temporal' },
  };
}

/** The App's ID and private key only: what the hosted runner needs (no webhook secret). */
export interface GitHubAppCredentials {
  readonly appId: string;
  readonly privateKey: string;
}

/**
 * The App credentials for `npm run review:once` (D80), which mints installation tokens but never
 * receives webhooks. Accepts the key with real newlines (a multi-line Actions secret) or with
 * literal `\n` escapes (a one-line `.env` value).
 */
export function loadGitHubAppCredentials(env: Env = process.env): GitHubAppCredentials {
  const parsed = parseEnv(z.object(appCredentialFields), env);
  return { appId: parsed.GITHUB_APP_ID, privateKey: parsed.GITHUB_APP_PRIVATE_KEY };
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

/** The port a self-hosted receiver listens on (`PORT`, default 3000). Not used on Vercel. */
export function loadReceiverPort(env: Env = process.env): number {
  return parseEnv(z.object({ PORT: portSchema }), env).PORT;
}
