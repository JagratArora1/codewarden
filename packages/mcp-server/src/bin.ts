#!/usr/bin/env node
import { ConfigError } from '@codewarden/core';
import { startStdioServer } from './stdio.js';

// stdout is the MCP transport: a configuration problem goes to stderr, and the process exits.
try {
  await startStdioServer();
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  process.stderr.write(`codewarden-mcp: ${error.message}\n`);
  process.exitCode = 1;
}
