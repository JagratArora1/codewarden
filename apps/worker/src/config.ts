import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  parseEnv,
  scannerEnvFields,
  scannerSettingsFromEnv,
  type Env,
  type SandboxSettings,
  type ScannerTool,
} from '@codewarden/core';
import { REVIEW_BACKENDS, type ReviewBackendKind } from '@codewarden/github-app';

/**
 * How scanners are executed (defined in core, shared with the MCP server).
 * - docker: the hardened sandbox image (no network, read-only FS, CPU/memory/time limits). Required in production.
 * - local:  run scanner binaries directly on the host. Development only; offers no isolation.
 */
export { SANDBOX_MODES, type SandboxMode } from '@codewarden/core';

const workerEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    TEMPORAL_ADDRESS: z.string().min(1).default('localhost:7233'),
    TEMPORAL_NAMESPACE: z.string().min(1).default('default'),
    TEMPORAL_TASK_QUEUE: z.string().min(1).default('codewarden-review'),
    // Activities this worker runs at once. Each scan starts a sandbox container, and Temporal's
    // default of 100 let a burst of 13 PRs overload Docker Desktop on the trial PC (D74).
    CODEWARDEN_WORKER_MAX_ACTIVITIES: z.coerce.number().int().min(1).max(32).default(2),
    // CODEWARDEN_SANDBOX (default docker), the image, limits, OSV database and scanner binaries.
    ...scannerEnvFields('docker'),
    CODEWARDEN_WORKSPACE_DIR: z.string().min(1).optional(),
    CODEWARDEN_CHECKOUT_MAX_FILES: z.coerce.number().int().min(1).max(1_000_000).default(50_000),
    CODEWARDEN_CHECKOUT_MAX_MB: z.coerce.number().int().min(1).max(20_000).default(500),
    CODEWARDEN_CHECKOUT_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(3600).default(300),
    // The receiver's switch (D80), read here only so the worker leaves the reaction poll to
    // GitHub Actions in hosted mode (D83).
    CODEWARDEN_REVIEW_BACKEND: z.enum(REVIEW_BACKENDS).default('temporal'),
  })
  .refine((env) => !(env.NODE_ENV === 'production' && env.CODEWARDEN_SANDBOX === 'local'), {
    message: 'local scanner execution has no isolation and is not allowed when NODE_ENV=production',
    path: ['CODEWARDEN_SANDBOX'],
  });

export interface WorkerConfig {
  readonly temporal: {
    readonly address: string;
    readonly namespace: string;
    readonly taskQueue: string;
    /** At most this many activities (checkouts, scans, triage, GitHub calls) at once. */
    readonly maxConcurrentActivities: number;
  };
  readonly sandbox: SandboxSettings;
  /** Scanner executables for the local-exec mode (development only). */
  readonly binaries: Readonly<Record<ScannerTool, string>>;
  readonly checkout: {
    /** Workspaces are created here, and cleanup deletes only inside it. */
    readonly workspaceRoot: string;
    readonly maxFiles: number;
    readonly maxBytes: number;
    readonly timeoutSeconds: number;
  };
  /**
   * `CODEWARDEN_REVIEW_BACKEND` (default `temporal`). With `actions` (hosted mode) the worker
   * doesn't start the reaction-polling cron, because `reactions.yml` polls instead (D83).
   */
  readonly reviewBackend: ReviewBackendKind;
}

export function loadWorkerConfig(env: Env = process.env): WorkerConfig {
  const parsed = parseEnv(workerEnvSchema, env);
  const scanners = scannerSettingsFromEnv(parsed);
  return {
    temporal: {
      address: parsed.TEMPORAL_ADDRESS,
      namespace: parsed.TEMPORAL_NAMESPACE,
      taskQueue: parsed.TEMPORAL_TASK_QUEUE,
      maxConcurrentActivities: parsed.CODEWARDEN_WORKER_MAX_ACTIVITIES,
    },
    sandbox: scanners.sandbox,
    binaries: scanners.binaries,
    checkout: {
      workspaceRoot: parsed.CODEWARDEN_WORKSPACE_DIR ?? join(tmpdir(), 'codewarden-reviews'),
      maxFiles: parsed.CODEWARDEN_CHECKOUT_MAX_FILES,
      maxBytes: parsed.CODEWARDEN_CHECKOUT_MAX_MB * 1024 * 1024,
      timeoutSeconds: parsed.CODEWARDEN_CHECKOUT_TIMEOUT_SECONDS,
    },
    reviewBackend: parsed.CODEWARDEN_REVIEW_BACKEND,
  };
}
