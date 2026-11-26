import { z } from 'zod';
import type { ScannerTool } from './finding.js';
import { createDockerRunner, SANDBOX_SCAN_ROOT } from './scanners/docker-runner.js';
import { createLocalRunner } from './scanners/local-runner.js';
import type { ScannerRunner } from './scanners/runner.js';

/**
 * How scanners are executed (ARCHITECTURE §8.2):
 * - docker: the hardened sandbox image (no network, read-only file system, CPU, memory and time
 *   limits). Required for the worker in production; recommended for untrusted repositories.
 * - local: the scanner binaries run directly on the host, with no isolation.
 */
export const SANDBOX_MODES = ['docker', 'local'] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

const executable = (fallback: string) => z.string().min(1).max(4096).default(fallback);

/**
 * The scanner variables the worker and the MCP server share, as zod fields to spread into a
 * package's environment schema, so both parse them the same way. Only the default mode differs:
 * the worker defaults to `docker`, the MCP server to `local` (D66).
 */
export function scannerEnvFields(defaultMode: SandboxMode) {
  return {
    CODEWARDEN_SANDBOX: z.enum(SANDBOX_MODES).default(defaultMode),
    CODEWARDEN_SANDBOX_IMAGE: z.string().min(1).default('codewarden-scanners:local'),
    CODEWARDEN_SCAN_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(1800).default(300),
    CODEWARDEN_SANDBOX_MEMORY_MB: z.coerce.number().int().min(256).max(8192).default(1024),
    CODEWARDEN_SANDBOX_CPUS: z.coerce.number().positive().max(8).default(1),
    CODEWARDEN_OSV_DB_DIR: z.string().min(1).optional(),
    CODEWARDEN_SEMGREP_BIN: executable('semgrep'),
    CODEWARDEN_GITLEAKS_BIN: executable('gitleaks'),
    CODEWARDEN_OSV_SCANNER_BIN: executable('osv-scanner'),
  };
}

/** The parsed values of `scannerEnvFields`. */
export type ScannerEnv = z.output<z.ZodObject<ReturnType<typeof scannerEnvFields>>>;

export interface SandboxSettings {
  readonly mode: SandboxMode;
  readonly image: string;
  /** Wall-clock limit for each scanner run, in both modes. */
  readonly timeoutSeconds: number;
  readonly memoryMb: number;
  readonly cpus: number;
  /** The OSV offline database for the Docker sandbox (D43); without it OSV-Scanner fails there. */
  readonly osvDatabaseDir: string | undefined;
}

export interface ScannerSettings {
  readonly sandbox: SandboxSettings;
  /** Scanner executables for the local mode: a name on PATH or an absolute path. */
  readonly binaries: Readonly<Record<ScannerTool, string>>;
}

export function scannerSettingsFromEnv(parsed: ScannerEnv): ScannerSettings {
  return {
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
  };
}

/** A runner for one host directory, and that directory as the runner's scanners see it. */
export interface ScanTarget {
  readonly runner: ScannerRunner;
  /**
   * Pass it as `scanDirectory`'s `root`: the host directory for local scanners, `/src` in the
   * Docker sandbox, which mounts the directory there. Findings come back relative to it, so
   * both give repo-relative paths.
   */
  readonly root: string;
}

/**
 * The runner for scanning `dir` (an absolute host path) under `settings`. The Docker runner
 * mounts exactly the directory it scans, so each directory gets its own. Throws
 * `ScannerConfigError` when the sandbox can't use the paths or image.
 */
export function createScanTarget(settings: ScannerSettings, dir: string): ScanTarget {
  const { sandbox, binaries } = settings;
  const timeoutMs = sandbox.timeoutSeconds * 1000;
  if (sandbox.mode === 'local') {
    const runner = createLocalRunner({
      binaries: {
        semgrep: { command: binaries.semgrep },
        gitleaks: { command: binaries.gitleaks },
        'osv-scanner': { command: binaries['osv-scanner'] },
      },
      timeoutMs,
    });
    return { runner, root: dir };
  }
  const runner = createDockerRunner({
    image: sandbox.image,
    sourceDir: dir,
    ...(sandbox.osvDatabaseDir === undefined ? {} : { osvDatabaseDir: sandbox.osvDatabaseDir }),
    limits: { memory: `${String(sandbox.memoryMb)}m`, cpus: sandbox.cpus },
    timeoutMs,
  });
  return { runner, root: SANDBOX_SCAN_ROOT };
}
