import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createDockerRunner,
  createLogger,
  SANDBOX_SCAN_ROOT,
  type Env,
  type ScanTarget,
} from '@codewarden/core';
// Test-only helpers from core's sources (not part of its public API).
import {
  FIXTURE_APP_DIR,
  fixtureSecret,
  plantFixtureSecret,
} from '../../core/src/test-support/fixture-secret.js';
import { loadMcpConfig } from './config.js';
import { createCodewardenServer } from './server.js';
import { defaultScannerFor } from './stdio.js';

// The MCP server with CODEWARDEN_SANDBOX=docker against the real scanner image, on core's fixture
// app. Opt-in, like the core sandbox suites: needs Docker and CODEWARDEN_SANDBOX_IMAGE (for
// example codewarden-scanners:local); OSV-Scanner also needs CODEWARDEN_OSV_DB_DIR, and without
// it the scan is reported incomplete. Triage is off: nothing reaches the network.
const image = process.env.CODEWARDEN_SANDBOX_IMAGE ?? '';
const osvDatabaseDir = process.env.CODEWARDEN_OSV_DB_DIR ?? '';
const run = promisify(execFile);

const ResultSchema = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  isError: z.boolean().optional(),
});
const ScanSchema = z.looseObject({
  complete: z.boolean(),
  findings: z.array(
    z.looseObject({
      ruleId: z.string(),
      category: z.string(),
      location: z.looseObject({ path: z.string() }),
    }),
  ),
  scanners: z.array(z.looseObject({ tool: z.string(), status: z.string() })),
});

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function connect(env: Env, scannerFor?: (dir: string) => ScanTarget) {
  const config = loadMcpConfig(env);
  const logs: string[] = [];
  const server = createCodewardenServer({
    config,
    env,
    scannerFor: scannerFor ?? defaultScannerFor(config),
    logger: createLogger({ level: 'info', destination: { write: (line) => logs.push(line) } }),
  });
  const client = new Client({ name: 'codewarden-sandbox-test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  return { client, logs, config };
}

/** IDs of containers (running or not) whose name starts with `prefix`. */
async function containersNamed(prefix: string): Promise<string[]> {
  const { stdout } = await run(
    'docker',
    ['ps', '--all', '--quiet', '--filter', `name=^${prefix}-`],
    { timeout: 60_000, windowsHide: true },
  );
  return stdout.split('\n').filter((line) => line.trim() !== '');
}

async function until(condition: () => Promise<boolean> | boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe.skipIf(image === '')('the MCP server in the Docker sandbox (opt-in)', () => {
  const root = realpathSync.native(FIXTURE_APP_DIR);
  const env: Env = {
    CODEWARDEN_MCP_ALLOWED_ROOTS: root,
    CODEWARDEN_SANDBOX: 'docker',
    CODEWARDEN_SANDBOX_IMAGE: image,
    CODEWARDEN_SCAN_TIMEOUT_SECONDS: '900',
    ...(osvDatabaseDir === '' ? {} : { CODEWARDEN_OSV_DB_DIR: osvDatabaseDir }),
  };

  it(
    'scans the allowed directory mounted at /src and returns repo-relative findings',
    { timeout: 900_000 },
    async () => {
      plantFixtureSecret();
      const { client } = await connect(env);
      const result = ResultSchema.parse(
        await client.callTool(
          { name: 'scan_repo', arguments: { path: root, triage: false } },
          undefined,
          { timeout: 900_000 },
        ),
      );
      const text = result.content.map((block) => block.text).join('');
      expect(result.isError ?? false, text).toBe(false);
      const scan = ScanSchema.parse(JSON.parse(text));
      expect(scan.scanners).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tool: 'semgrep', status: 'ok' }),
          expect.objectContaining({ tool: 'gitleaks', status: 'ok' }),
          expect.objectContaining({
            tool: 'osv-scanner',
            status: osvDatabaseDir === '' ? 'failed' : 'ok',
          }),
        ]),
      );
      expect(scan.complete).toBe(osvDatabaseDir !== '');
      const paths = scan.findings.map((finding) => finding.location.path);
      expect(paths).toContain('src/server.js');
      expect(scan.findings.some((finding) => finding.category === 'secret')).toBe(true);
      // Repo-relative: neither the host path nor the sandbox mount point leaks into a finding.
      for (const path of paths) {
        expect(path.startsWith('/'), path).toBe(false);
        expect(path.includes(SANDBOX_SCAN_ROOT), path).toBe(false);
      }
      expect(text).not.toContain(root);
      expect(text).not.toContain(fixtureSecret());
    },
  );

  it(
    'a cancelled scan stops and removes its containers, and the next call runs',
    { timeout: 900_000 },
    async () => {
      // The default target, with a name prefix only this test uses, so its containers can be
      // told apart from any other sandbox test's.
      const prefix = `cwmcp-${randomBytes(4).toString('hex')}`;
      const config = loadMcpConfig(env);
      const { client, logs } = await connect(env, (dir) => ({
        runner: createDockerRunner({
          image,
          sourceDir: dir,
          ...(config.sandbox.osvDatabaseDir === undefined
            ? {}
            : { osvDatabaseDir: config.sandbox.osvDatabaseDir }),
          timeoutMs: config.sandbox.timeoutSeconds * 1000,
          namePrefix: prefix,
        }),
        root: SANDBOX_SCAN_ROOT,
      }));
      const controller = new AbortController();
      const pending = client.callTool(
        { name: 'scan_repo', arguments: { path: root, triage: false } },
        undefined,
        { signal: controller.signal, timeout: 900_000 },
      );
      // Cancel once the scanners' containers exist.
      await until(async () => (await containersNamed(prefix)).length > 0, 120_000);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      controller.abort();
      await expect(pending).rejects.toThrow();
      await until(() => logs.some((line) => line.includes('"outcome":"cancelled"')), 120_000);
      // `docker rm --force` ran before the scan settled; version containers that had already
      // exited are removed by --rm, which the daemon may finish a moment later.
      await until(async () => (await containersNamed(prefix)).length === 0, 30_000);

      const next = ResultSchema.parse(
        await client.callTool({ name: 'list_findings', arguments: {} }, undefined, {
          timeout: 60_000,
        }),
      );
      // The cancelled scan recorded nothing, and the session still answers.
      expect(next.isError).toBe(true);
      expect(next.content.map((block) => block.text).join('')).toContain(
        'No scan has finished in this session yet',
      );
    },
  );
});
