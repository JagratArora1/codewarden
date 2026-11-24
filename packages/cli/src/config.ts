import { z } from 'zod';
import { parseEnv, type Env, type ScannerTool } from '@codewarden/core';

const executable = (fallback: string) => z.string().min(1).max(4096).default(fallback);

const cliEnvSchema = z.object({
  CODEWARDEN_SEMGREP_BIN: executable('semgrep'),
  CODEWARDEN_GITLEAKS_BIN: executable('gitleaks'),
  CODEWARDEN_OSV_SCANNER_BIN: executable('osv-scanner'),
  // Same variable and limits as the worker (apps/worker/src/config.ts).
  CODEWARDEN_SCAN_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(1800).default(300),
});

export interface CliConfig {
  /** Executable for each scanner: a name on PATH or an absolute path. */
  readonly binaries: Readonly<Record<ScannerTool, string>>;
  readonly timeoutSeconds: number;
}

/** Load the CLI's configuration from environment variables (defaults to `process.env`). */
export function loadCliConfig(env: Env = process.env): CliConfig {
  const parsed = parseEnv(cliEnvSchema, env);
  return {
    binaries: {
      semgrep: parsed.CODEWARDEN_SEMGREP_BIN,
      gitleaks: parsed.CODEWARDEN_GITLEAKS_BIN,
      'osv-scanner': parsed.CODEWARDEN_OSV_SCANNER_BIN,
    },
    timeoutSeconds: parsed.CODEWARDEN_SCAN_TIMEOUT_SECONDS,
  };
}
