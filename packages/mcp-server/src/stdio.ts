import type { Readable, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  createLocalRunner,
  createLogger,
  hasAnthropicCredentials,
  loadCoreConfig,
  type CreateMessage,
  type Env,
  type ScannerRunner,
} from '@codewarden/core';
import { loadMcpConfig, type McpConfig } from './config.js';
import { createCodewardenServer } from './server.js';

/** The local-exec runner with the configured scanner binaries (as the CLI uses). */
export function defaultRunner(config: McpConfig): ScannerRunner {
  return createLocalRunner({
    binaries: {
      semgrep: { command: config.binaries.semgrep },
      gitleaks: { command: config.binaries.gitleaks },
      'osv-scanner': { command: config.binaries['osv-scanner'] },
    },
    timeoutMs: config.timeoutSeconds * 1000,
  });
}

export interface StdioServerOptions {
  readonly env?: Env;
  /** Default: process.stdin. */
  readonly stdin?: Readable;
  /** The MCP transport. Default: process.stdout. Nothing else may write to it. */
  readonly stdout?: Writable;
  /** Logs (JSON lines). Default: process.stderr. */
  readonly stderr?: Writable;
  readonly createRunner?: (config: McpConfig) => ScannerRunner;
  readonly createMessage?: CreateMessage;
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
    runner: (options.createRunner ?? defaultRunner)(config),
    logger,
    ...(options.createMessage === undefined ? {} : { createMessage: options.createMessage }),
  });
  await server.connect(new StdioServerTransport(options.stdin, options.stdout));
  if (config.allowedRoots.length === 0) {
    logger.warn(
      { event: 'mcp.no_roots' },
      'CODEWARDEN_MCP_ALLOWED_ROOTS is empty, so scan tools refuse every path',
    );
  }
  logger.info(
    {
      event: 'mcp.started',
      allowedRoots: config.allowedRoots.length,
      triage: hasAnthropicCredentials(env),
      sessionBudgetUsd: config.sessionBudgetUsd,
    },
    'codewarden MCP server listening on stdio',
  );
  return server;
}
