import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { parseEnv, type Env, type ScannerTool } from '@codewarden/core';

/**
 * How scanners are executed.
 * - docker: the hardened sandbox image (no network, read-only FS, CPU/memory/time limits). Required in production.
 * - local:  run scanner binaries directly on the host. Development only; offers no isolation.
 */
export const SANDBOX_MODES = ['docker', 'local'] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

const workerEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    TEMPORAL_ADDRESS: z.string().min(1).default('localhost:7233'),
    TEMPORAL_NAMESPACE: z.string().min(1).default('default'),
    TEMPORAL_TASK_QUEUE: z.string().min(1).default('codewarden-review'),
    CODEWARDEN_SANDBOX: z.enum(SANDBOX_MODES).default('docker'),
    CODEWARDEN_SANDBOX_IMAGE: z.string().min(1).default('codewarden-scanners:local'),
    CODEWARDEN_SCAN_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(1800).default(300),
    CODEWARDEN_SANDBOX_MEMORY_MB: z.coerce.number().int().min(256).max(8192).default(1024),
    CODEWARDEN_SANDBOX_CPUS: z.coerce.number().positive().max(8).default(1),
    CODEWARDEN_WORKSPACE_DIR: z.string().min(1).optional(),
    CODEWARDEN_SEMGREP_BIN: z.string().min(1).default('semgrep'),
    CODEWARDEN_GITLEAKS_BIN: z.string().min(1).default('gitleaks'),
    CODEWARDEN_OSV_SCANNER_BIN: z.string().min(1).default('osv-scanner'),
    CODEWARDEN_OSV_DB_DIR: z.string().min(1).optional(),
    CODEWARDEN_CHECKOUT_MAX_FILES: z.coerce.number().int().min(1).max(1_000_000).default(50_000),
    CODEWARDEN_CHECKOUT_MAX_MB: z.coerce.number().int().min(1).max(20_000).default(500),
    CODEWARDEN_CHECKOUT_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(3600).default(300),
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
  };
  readonly sandbox: {
    readonly mode: SandboxMode;
    readonly image: string;
    readonly timeoutSeconds: number;
    readonly memoryMb: number;
    readonly cpus: number;
    /** The OSV offline database for the Docker sandbox (M6); without it OSV-Scanner fails there. */
    readonly osvDatabaseDir: string | undefined;
  };
  /** Scanner executables for the local-exec mode (development only). */
  readonly binaries: Readonly<Record<ScannerTool, string>>;
  readonly checkout: {
    /** Workspaces are created here, and cleanup deletes only inside it. */
    readonly workspaceRoot: string;
    readonly maxFiles: number;
    readonly maxBytes: number;
    readonly timeoutSeconds: number;
  };
}

export function loadWorkerConfig(env: Env = process.env): WorkerConfig {
  const parsed = parseEnv(workerEnvSchema, env);
  return {
    temporal: {
      address: parsed.TEMPORAL_ADDRESS,
      namespace: parsed.TEMPORAL_NAMESPACE,
      taskQueue: parsed.TEMPORAL_TASK_QUEUE,
    },
    sandbox: {
      mode: parsed.CODEWARDEN_SANDBOX,
      image: parsed.CODEWARDEN_SANDBOX_IMAGE,
      timeoutSeconds: parsed.CODEWARDEN_SCAN_TIMEOUT_SECONDS,
      memoryMb: parsed.CODEWARDEN_SANDBOX_MEMORY_MB,
      cpus: parsed.CODEWARDEN_SANDBOX_CPUS,
      osvDatabaseDir: parsed.CODEWARDEN_OSV_DB_DIR,
    },
    binaries: {
      semgrep: parsed.CODEWARDEN_SEMGREP_BIN,
      gitleaks: parsed.CODEWARDEN_GITLEAKS_BIN,
      'osv-scanner': parsed.CODEWARDEN_OSV_SCANNER_BIN,
    },
    checkout: {
      workspaceRoot: parsed.CODEWARDEN_WORKSPACE_DIR ?? join(tmpdir(), 'codewarden-reviews'),
      maxFiles: parsed.CODEWARDEN_CHECKOUT_MAX_FILES,
      maxBytes: parsed.CODEWARDEN_CHECKOUT_MAX_MB * 1024 * 1024,
      timeoutSeconds: parsed.CODEWARDEN_CHECKOUT_TIMEOUT_SECONDS,
    },
  };
}
