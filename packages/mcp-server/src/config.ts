import path from 'node:path';
import { z } from 'zod';
import {
  parseEnv,
  scannerEnvFields,
  scannerSettingsFromEnv,
  type Env,
  type ScannerSettings,
} from '@codewarden/core';

/** Most allowed roots accepted; a longer list is more likely a mistake than a need. */
export const MAX_ALLOWED_ROOTS = 64;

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
    // The worker's scanner variables, parsed by the same core fields. The default stays `local`
    // (D66), so existing setups keep working; `docker` is recommended for untrusted repositories.
    ...scannerEnvFields('local'),
    CODEWARDEN_MCP_SESSION_BUDGET_USD: z.coerce.number().min(0).max(1000).default(5),
  });

export interface McpConfig extends ScannerSettings {
  /**
   * Directories the tools may scan, as configured (absolute). Each is resolved with realpath on
   * every call, so a root that is itself a symlink works and one created later is picked up.
   */
  readonly allowedRoots: readonly string[];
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
    ...scannerSettingsFromEnv(parsed),
    sessionBudgetUsd: parsed.CODEWARDEN_MCP_SESSION_BUDGET_USD,
  };
}
