import { PassThrough } from 'node:stream';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigError, type ScannerRunner } from '@codewarden/core';
import { startStdioServer } from './stdio.js';

// stdout is the MCP transport: it must carry JSON-RPC messages and nothing else, while every
// log line goes to stderr (PLAN task 5.1).

const noScanner: ScannerRunner = {
  version: () => Promise.reject(new Error('no scanner in this test')),
  run: () => Promise.reject(new Error('no scanner in this test')),
};

const JsonRpcResponse = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number(),
  result: z.looseObject({}),
});

function collect(stream: PassThrough): string[] {
  const chunks: string[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
  return chunks;
}

async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the server');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const request = (id: number, method: string, params: Record<string, unknown> = {}) =>
  `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;

describe('startStdioServer', () => {
  it('answers on stdout with JSON-RPC only and logs to stderr', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const out = collect(stdout);
    const err = collect(stderr);
    const server = await startStdioServer({
      env: {},
      stdin,
      stdout,
      stderr,
      createScannerFor: () => (dir) => ({ runner: noScanner, root: dir }),
    });
    try {
      stdin.write(
        request(1, 'initialize', {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'codewarden-test', version: '0.0.0' },
        }),
      );
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      stdin.write(request(2, 'tools/list'));
      await until(() => out.join('').split('\n').filter(Boolean).length >= 2);

      const lines = out.join('').split('\n').filter(Boolean);
      const responses = lines.map((line) => JsonRpcResponse.parse(JSON.parse(line)));
      expect(responses.map((response) => response.id)).toEqual([1, 2]);
      expect(responses[0]?.result).toMatchObject({ serverInfo: { name: 'codewarden' } });
      expect(JSON.stringify(responses[1]?.result)).toContain('scan_diff');

      const logs = err.join('');
      expect(logs).toContain('"event":"mcp.started"');
      expect(logs).toContain('"event":"mcp.no_roots"');
      expect(lines.join('')).not.toContain('"event"');
    } finally {
      await server.close();
    }
  });

  it('fails on bad configuration before writing anything to stdout', async () => {
    const stdout = new PassThrough();
    const out = collect(stdout);
    await expect(
      startStdioServer({
        env: { CODEWARDEN_MCP_ALLOWED_ROOTS: 'relative/path' },
        stdin: new PassThrough(),
        stdout,
        stderr: new PassThrough(),
        createScannerFor: () => (dir) => ({ runner: noScanner, root: dir }),
      }),
    ).rejects.toThrow(ConfigError);
    expect(out).toEqual([]);
  });
});
