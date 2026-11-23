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
