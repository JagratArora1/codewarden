import path from 'node:path';
import { z } from 'zod';
import { parseEnv, type Env, type ScannerTool } from '@codewarden/core';

/** Most allowed roots accepted; a longer list is more likely a mistake than a need. */
export const MAX_ALLOWED_ROOTS = 64;

const executable = (fallback: string) => z.string().min(1).max(4096).default(fallback);

/** `CODEWARDEN_MCP_ALLOWED_ROOTS`: absolute directories separated by the OS path delimiter. */
const allowedRoots = (platformPath: path.PlatformPath) =>
  z
    .string()
    .max(64 * 1024)
    .default('')
    .transform((value) =>
      value
        .split(platformPath.delimiter)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ''),
    )
    .refine((roots) => roots.length <= MAX_ALLOWED_ROOTS, {
      message: `at most ${MAX_ALLOWED_ROOTS} entries`,
    })
    .refine((roots) => roots.every((root) => platformPath.isAbsolute(root)), {
      message: `every entry must be an absolute path (separate entries with "${platformPath.delimiter}")`,
    });

const mcpEnvSchema = (platformPath: path.PlatformPath) =>
  z.object({
    CODEWARDEN_MCP_ALLOWED_ROOTS: allowedRoots(platformPath),
    // Same variables, defaults and limits as the CLI (packages/cli/src/config.ts).
    CODEWARDEN_SEMGREP_BIN: executable('semgrep'),
    CODEWARDEN_GITLEAKS_BIN: executable('gitleaks'),
    CODEWARDEN_OSV_SCANNER_BIN: executable('osv-scanner'),
    CODEWARDEN_SCAN_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(1800).default(300),
    CODEWARDEN_MCP_SESSION_BUDGET_USD: z.coerce.number().min(0).max(1000).default(5),
  });

export interface McpConfig {
  /**
   * Directories the tools may scan, as configured (absolute). Each is resolved with realpath on
   * every call, so a root that is itself a symlink works and one created later is picked up.
   */
  readonly allowedRoots: readonly string[];
  /** Executable for each scanner: a name on PATH or an absolute path. */
  readonly binaries: Readonly<Record<ScannerTool, string>>;
  readonly timeoutSeconds: number;
  /**
   * Most estimated LLM spend for one MCP session (one server process); 0 turns triage off.
   * Each scan is also capped by `CODEWARDEN_MAX_COST_USD_PER_PR` (core config).
   */
  readonly sessionBudgetUsd: number;
}

/** Load the MCP server's configuration from environment variables (defaults to `process.env`). */
export function loadMcpConfig(
  env: Env = process.env,
  platformPath: path.PlatformPath = path,
): McpConfig {
  const parsed = parseEnv(mcpEnvSchema(platformPath), env);
  return {
    allowedRoots: parsed.CODEWARDEN_MCP_ALLOWED_ROOTS,
    binaries: {
      semgrep: parsed.CODEWARDEN_SEMGREP_BIN,
      gitleaks: parsed.CODEWARDEN_GITLEAKS_BIN,
      'osv-scanner': parsed.CODEWARDEN_OSV_SCANNER_BIN,
    },
    timeoutSeconds: parsed.CODEWARDEN_SCAN_TIMEOUT_SECONDS,
    sessionBudgetUsd: parsed.CODEWARDEN_MCP_SESSION_BUDGET_USD,
  };
}
