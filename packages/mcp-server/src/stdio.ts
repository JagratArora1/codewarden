import type { Readable, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  createLogger,
  createScanTarget,
  hasTriageCredentials,
  loadCoreConfig,
  type CreateMessage,
  type CreateResponse,
  type Env,
  type ScanTarget,
} from '@codewarden/core';
import { loadMcpConfig, type McpConfig } from './config.js';
import { createCodewardenServer } from './server.js';

/**
 * Scanners as `CODEWARDEN_SANDBOX` says: local processes with the configured binaries (as the
 * CLI runs them), or the Docker sandbox with the scanned directory mounted read-only at `/src`
 * (as the worker runs them).
 */
export function defaultScannerFor(config: McpConfig): (dir: string) => ScanTarget {
  return (dir) => createScanTarget(config, dir);
}

export interface StdioServerOptions {
  readonly env?: Env;
  /** Default: process.stdin. */
  readonly stdin?: Readable;
  /** The MCP transport. Default: process.stdout. Nothing else may write to it. */
  readonly stdout?: Writable;
  /** Logs (JSON lines). Default: process.stderr. */
  readonly stderr?: Writable;
  /** Default: `defaultScannerFor` (tests inject fake runners). */
  readonly createScannerFor?: (config: McpConfig) => (dir: string) => ScanTarget;
  readonly createMessage?: CreateMessage;
  readonly createResponse?: CreateResponse;
}

/**
 * Start the server on stdio (PLAN task 5.1). stdout carries only MCP messages, so every log line
 * goes to stderr, which MCP clients keep as the server's log. Throws `ConfigError` on bad
 * configuration before anything is written to stdout.
 */
export async function startStdioServer(options: StdioServerOptions = {}): Promise<McpServer> {
  const env = options.env ?? process.env;
  const core = loadCoreConfig(env);
  const config = loadMcpConfig(env);
  const logger = createLogger({
    name: 'codewarden-mcp',
    level: core.logLevel,
    destination: options.stderr ?? process.stderr,
  });
  const server = createCodewardenServer({
    config,
    env,
    scannerFor: (options.createScannerFor ?? defaultScannerFor)(config),
    logger,
    ...(options.createMessage === undefined ? {} : { createMessage: options.createMessage }),
    ...(options.createResponse === undefined ? {} : { createResponse: options.createResponse }),
  });
  await server.connect(new StdioServerTransport(options.stdin, options.stdout));
  if (config.allowedRoots.length === 0) {
    logger.warn(
      { event: 'mcp.no_roots' },
      'CODEWARDEN_MCP_ALLOWED_ROOTS is empty, so scan tools refuse every path',
    );
  }
  if (config.sandbox.mode === 'docker' && config.sandbox.osvDatabaseDir === undefined) {
    logger.warn(
      { event: 'mcp.no_osv_database' },
      'CODEWARDEN_OSV_DB_DIR is not set, so OSV-Scanner fails in the sandbox and every scan is incomplete',
    );
  }
  logger.info(
    {
      event: 'mcp.started',
      sandbox: config.sandbox.mode,
      allowedRoots: config.allowedRoots.length,
      triageProvider: core.triage.provider,
      triage: hasTriageCredentials(env, core.triage.provider),
      lifetimeBudgetUsd: core.lifetime.budgetUsd ?? null,
      sessionBudgetUsd: config.sessionBudgetUsd,
    },
    'codewarden MCP server listening on stdio',
  );
  return server;
}
