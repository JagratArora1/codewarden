import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { Progress } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createFileSpendLedger,
  createLogger,
  SANDBOX_SCAN_ROOT,
  ScannerRunError,
  type ApiMessage,
  type CreateMessage,
  type CreateResponse,
  type Env,
  type ScannerRunner,
  type SpendLedger,
  type ScannerTool,
} from '@codewarden/core';
// Test-only helpers from core's sources (not part of its public API).
import { fixtureSecret, withFixtureSecret } from '../../core/src/test-support/fixture-secret.js';
import { loadMcpConfig } from './config.js';
import { UNTRUSTED_NOTICE } from './handlers.js';
import { createCodewardenServer } from './server.js';
import { MAX_DIFF_BYTES } from './tools.js';

// The server through the SDK's own client and in-memory transport (PLAN task 5.3): the same
// JSON-RPC path a real client takes, with an in-memory scanner runner replaying the real scanner
// output captured from core's fixture app, and a fake model. Nothing touches the network.

const CORE_FIXTURES = new URL('../../core/src/fixtures/', import.meta.url);
const capture = (file: string): string =>
  readFileSync(new URL(`scanner-output/${file}`, CORE_FIXTURES), 'utf8');
const VERSIONS: Record<ScannerTool, string> = {
  semgrep: '1.184.0',
  gitleaks: '8.30.1',
  'osv-scanner': '2.7.0',
};
const BACKSLASH = String.fromCharCode(92);
// Assembled at runtime; never a real key. The fake model never calls the network.
const FAKE_KEY = ['sk', 'ant', 'test', 'not-a-key'].join('-');

let base: string;
let root: string;
let otherRoot: string;
let outside: string;
let outputs: Record<ScannerTool, string>;

/** Can this machine create a directory link? (Windows junctions need no privilege.) */
function probeDirectoryLinks(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'codewarden-mcp-probe-'));
  try {
    mkdirSync(join(dir, 'target'));
    symlinkSync(join(dir, 'target'), join(dir, 'link'), 'junction');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const directoryLinks = probeDirectoryLinks();

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'codewarden-mcp-')));
  root = join(base, 'repo');
  otherRoot = join(base, 'other');
  outside = join(base, 'outside');
  for (const dir of [root, otherRoot, outside]) mkdirSync(dir);
  // Real files behind the replayed findings, so code windows (and their redaction) are exercised.
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'config'));
  writeFileSync(
    join(root, 'src', 'server.js'),
    readFileSync(new URL('vulnerable-app/src/server.js', CORE_FIXTURES), 'utf8'),
  );
  writeFileSync(
    join(root, 'config', 'credentials.local.js'),
    ["'use strict';", '// fake', '// fake', `module.exports = { API_TOKEN: '${fixtureSecret()}' };`]
      .join('\n')
      .concat('\n'),
  );
  writeFileSync(join(outside, 'id_ed25519'), 'not a key\n');
  if (directoryLinks) symlinkSync(outside, join(root, 'escape'), 'junction');
  outputs = {
    // Semgrep ran on Windows: make its relative paths portable for this test.
    semgrep: capture('semgrep.sarif').replaceAll(
      `src${BACKSLASH}${BACKSLASH}server.js`,
      'src/server.js',
    ),
    gitleaks: withFixtureSecret(capture('gitleaks.sarif')),
    // OSV-Scanner reports absolute lockfile paths: point them at this test's root.
    'osv-scanner': capture('osv-scanner.json').replaceAll(
      'C:/scan-root',
      root.replaceAll(BACKSLASH, '/'),
    ),
  };
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

/** Scanner runs in flight, and the most seen at once. */
interface Concurrency {
  now: number;
  max: number;
}

interface FakeRunnerOptions {
  /** Output per scanner. Default: the captures, for a local scan of `root`. */
  readonly served?: Record<ScannerTool, string>;
  /** Runs answer once this settles (default: after 10 ms), unless their signal aborts first. */
  readonly hold?: Promise<void>;
  /** Scanners whose run was cancelled through its signal. */
  readonly cancelled?: ScannerTool[];
  /** Called as each run starts. */
  readonly onRun?: () => void;
}

/**
 * An in-memory runner serving the captured output after a short delay (so parallel calls would
 * overlap); records where each scanner ran and how many ran at once. Honours the run's abort
 * signal as the real runners do: the run rejects with `ScannerRunError` reason `cancelled`.
 */
function fakeRunner(
  calls: string[],
  concurrency: Concurrency,
  options: FakeRunnerOptions = {},
): ScannerRunner {
  return {
    version: (tool) => Promise.resolve(VERSIONS[tool]),
    run: async (command, runOptions) => {
      calls.push(`${command.tool} in ${runOptions.cwd}`);
      options.onRun?.();
      concurrency.now += 1;
      concurrency.max = Math.max(concurrency.max, concurrency.now);
      try {
        await new Promise<void>((resolve, reject) => {
          const { signal } = runOptions;
          const onAbort = (): void => {
            options.cancelled?.push(command.tool);
            reject(new ScannerRunError(command.tool, 'cancelled'));
          };
          if (signal?.aborted === true) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
          void (options.hold ?? new Promise((wait) => setTimeout(wait, 10))).then(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      } finally {
        concurrency.now -= 1;
      }
      return {
        tool: command.tool,
        exitCode: 0,
        stdout: (options.served ?? outputs)[command.tool],
        stderrTail: '',
        durationMs: 10,
      };
    },
  };
}

/** The captured Semgrep SARIF with its first result copied into `count` different files. */
function manySastResults(count: number): string {
  const parsed = z
    .looseObject({ runs: z.array(z.looseObject({ results: z.array(z.unknown()) })) })
    .parse(JSON.parse(outputs.semgrep));
  const [run] = parsed.runs;
  const template = JSON.stringify(run?.results[0]);
  expect(template).toContain('"src/server.js"');
  const results = Array.from({ length: count }, (_, i): unknown =>
    JSON.parse(template.replace('"src/server.js"', `"gen/file-${String(i)}.js"`)),
  );
  return JSON.stringify({ ...parsed, runs: [{ ...run, results }] });
}

const VerdictReply = {
  verdict: 'true_positive',
  severity: 'high',
  exploitability: 'exploitable',
  confidence: 'high',
  attackScenario: 'An attacker sends a crafted name parameter.',
  fix: null,
} as const;

/** A fake model: a true-positive verdict whose reasoning quotes the planted secret (a leak). */
function fakeModel(sent: unknown[]): CreateMessage {
  return (params) => {
    sent.push(params);
    const reply: ApiMessage = {
      id: `msg_fake_${sent.length}`,
      model: params.model,
      stop_reason: 'end_turn',
      stop_details: null,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ...VerdictReply,
            reasoning: `User input reaches the sink; the file also holds ${fixtureSecret()}.`,
          }),
        } as { type: string },
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 900,
        iterations: null,
      },
    };
    return Promise.resolve(reply);
  };
}

interface Harness {
  readonly client: Client;
  readonly scannerCalls: string[];
  /** The directories the server asked for a runner for (the allowed real paths). */
  readonly targets: string[];
  readonly concurrency: Concurrency;
  readonly logs: string[];
  readonly call: (
    name: string,
    args: Record<string, unknown>,
    options?: RequestOptions,
  ) => Promise<{ text: string; isError: boolean }>;
}

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function connect(
  options: {
    roots?: string[];
    env?: Env;
    createMessage?: CreateMessage;
    createResponse?: CreateResponse;
    spendLedger?: SpendLedger;
    runner?: FakeRunnerOptions;
    /** Where the scanners see the directory: itself (local, the default) or `/src` (sandbox). */
    scanRoot?: (dir: string) => string;
  } = {},
): Promise<Harness> {
  const env: Env = {
    CODEWARDEN_MCP_ALLOWED_ROOTS: (options.roots ?? [root]).join(delimiter),
    ...options.env,
  };
  const scannerCalls: string[] = [];
  const targets: string[] = [];
  const concurrency: Concurrency = { now: 0, max: 0 };
  const logs: string[] = [];
  const runner = fakeRunner(scannerCalls, concurrency, options.runner);
  const server = createCodewardenServer({
    config: loadMcpConfig(env),
    env,
    scannerFor: (dir) => {
      targets.push(dir);
      return { runner, root: options.scanRoot?.(dir) ?? dir };
    },
    logger: createLogger({ level: 'info', destination: { write: (line) => logs.push(line) } }),
    ...(options.createMessage === undefined ? {} : { createMessage: options.createMessage }),
    ...(options.createResponse === undefined ? {} : { createResponse: options.createResponse }),
    ...(options.spendLedger === undefined ? {} : { spendLedger: options.spendLedger }),
  });
  const client = new Client({ name: 'codewarden-test', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  const ResultSchema = z.object({
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    isError: z.boolean().optional(),
  });
  return {
    client,
    scannerCalls,
    targets,
    concurrency,
    logs,
    call: async (name, args, requestOptions) => {
      const result = ResultSchema.parse(
        await client.callTool({ name, arguments: args }, undefined, requestOptions),
      );
      return {
        text: result.content.map((block) => block.text).join(''),
        isError: result.isError ?? false,
      };
    },
  };
}

const FindingSummarySchema = z.object({
  id: z.string(),
  severity: z.string(),
  category: z.string(),
  ruleId: z.string(),
  location: z.object({ path: z.string(), startLine: z.number(), endLine: z.number() }),
  inDiff: z.boolean(),
  triage: z
    .object({
      status: z.string(),
      verdict: z.string().nullable(),
      reasoning: z.string().nullable(),
    })
    .nullable(),
});
const ScanResultSchema = z.object({
  notice: z.string(),
  scanId: z.string(),
  mode: z.enum(['repository', 'diff']),
  complete: z.boolean(),
  summary: z.object({ total: z.number(), listed: z.number(), unlisted: z.string().optional() }),
  triage: z.looseObject({ status: z.string() }),
  findings: z.array(FindingSummarySchema),
  scanners: z.array(z.object({ tool: z.string(), status: z.string() })),
});
const ExplainResultSchema = z.object({
  notice: z.string(),
  finding: z.looseObject({ id: z.string(), message: z.string() }),
  triage: z
    .looseObject({
      status: z.string(),
      triagedBy: z.string().nullable(),
      verdict: z.looseObject({ verdict: z.string(), reasoning: z.string() }).nullable(),
    })
    .nullable(),
  triageUnavailable: z.string().optional(),
});

const parseScan = (text: string) => ScanResultSchema.parse(JSON.parse(text));
const parseExplain = (text: string) => ExplainResultSchema.parse(JSON.parse(text));

// A modification of lines 19 and 20 of src/server.js; the SQL injection finding is on line 20.
const SERVER_DIFF = [
  'diff --git a/src/server.js b/src/server.js',
  '--- a/src/server.js',
  '+++ b/src/server.js',
  '@@ -18,3 +18,3 @@',
  '     // TRUE POSITIVE (CWE-89): the name parameter is concatenated into the SQL text.',
  "-    const sql = 'SELECT 1';",
  '-    db.query(sql);',
  `+    const sql = "SELECT * FROM users WHERE name = '" + url.searchParams.get('name') + "'";`,
  '+    db.query(sql, (err, rows) => res.end(JSON.stringify(rows)));',
  '',
].join('\n');

describe('codewarden MCP server: tools and input validation', () => {
  it('lists the four tools with JSON Schema inputs, read-only annotations and instructions', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'scan_repo',
      'scan_diff',
      'explain_finding',
      'list_findings',
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool.inputSchema.type).toBe('object');
    }
    // Only list_findings is closed-world: it reads the session's cache and calls no API.
    expect(tools.map((tool) => tool.annotations?.openWorldHint)).toEqual([true, true, true, false]);
    expect(tools[3]?.inputSchema).toMatchObject({
      properties: {
        scanId: { type: 'string' },
        offset: { type: 'integer', default: 0, minimum: 0 },
        limit: { type: 'integer', default: 100, minimum: 1, maximum: 100 },
      },
    });
    expect(tools[3]?.inputSchema.required ?? []).toEqual([]);
    expect(tools[0]?.inputSchema).toMatchObject({
      properties: { path: { type: 'string' }, triage: { type: 'boolean', default: true } },
      required: ['path'],
    });
    expect(tools[1]?.inputSchema.required).toEqual(['diff']);
    expect(client.getInstructions()).toContain('CODEWARDEN_MCP_ALLOWED_ROOTS');
  });

  it('rejects invalid input before any handler or scanner runs', async () => {
    const { call, scannerCalls } = await connect();
    const invalid: [string, Record<string, unknown>][] = [
      ['scan_repo', {}],
      ['scan_repo', { path: 42 }],
      ['scan_repo', { path: '' }],
      ['scan_repo', { path: `src${String.fromCharCode(0)}` }],
      ['scan_repo', { path: '.', triage: 'yes' }],
      ['scan_diff', { diff: '' }],
      ['scan_diff', { diff: 'x'.repeat(MAX_DIFF_BYTES + 1) }],
      ['explain_finding', { findingId: '../../etc/passwd' }],
      ['explain_finding', { findingId: 'a'.repeat(129) }],
      ['list_findings', { scanId: '../scan-1' }],
      ['list_findings', { offset: -1 }],
      ['list_findings', { offset: 1.5 }],
      ['list_findings', { limit: 0 }],
      ['list_findings', { limit: 101 }],
    ];
    for (const [name, args] of invalid) {
      const result = await call(name, args);
      expect(result.isError, `${name} ${JSON.stringify(args).slice(0, 60)}`).toBe(true);
      expect(result.text).toContain('Input validation error');
    }
    expect(scannerCalls).toEqual([]);
  });

  it('refuses an argument payload with too many elements', async () => {
    const { call } = await connect();
    const result = await call('scan_repo', {
      path: '.',
      ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`extra${i}`, i])),
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('more than the maximum');
  });
});

describe('codewarden MCP server: allowed roots', () => {
  it('refuses traversal and paths outside the allowed roots without running a scanner', async () => {
    const { call, scannerCalls } = await connect();
    for (const path of ['..', '../outside', outside, `${root}-evil`, join(root, '..', 'outside')]) {
      const result = await call('scan_repo', { path });
      expect(result.isError, path).toBe(true);
      expect(result.text).toContain('outside the allowed scan roots');
    }
    const diff = await call('scan_diff', { diff: SERVER_DIFF, repoPath: outside });
    expect(diff.isError).toBe(true);
    expect(diff.text).toContain('outside the allowed scan roots');
    expect(scannerCalls).toEqual([]);
  });

  it.skipIf(!directoryLinks)(
    'refuses a symlink inside a root that points outside it (realpath check)',
    async () => {
      const { call, scannerCalls } = await connect();
      for (const path of ['escape', join(root, 'escape')]) {
        const result = await call('scan_repo', { path });
        expect(result.isError, path).toBe(true);
        expect(result.text).toContain('outside the allowed scan roots');
      }
      const diff = await call('scan_diff', { diff: SERVER_DIFF, repoPath: 'escape' });
      expect(diff.isError).toBe(true);
      expect(scannerCalls).toEqual([]);
    },
  );

  it('refuses missing paths and files', async () => {
    const { call, scannerCalls } = await connect();
    for (const path of ['missing', join('src', 'server.js')]) {
      const result = await call('scan_repo', { path });
      expect(result.isError, path).toBe(true);
      expect(result.text).toContain('Not an existing directory');
    }
    expect(scannerCalls).toEqual([]);
  });

  it('refuses every path when no roots are configured', async () => {
    const { call, scannerCalls } = await connect({ roots: [] });
    const repo = await call('scan_repo', { path: root });
    expect(repo.isError).toBe(true);
    expect(repo.text).toContain('set CODEWARDEN_MCP_ALLOWED_ROOTS');
    const diff = await call('scan_diff', { diff: SERVER_DIFF });
    expect(diff.isError).toBe(true);
    expect(diff.text).toContain('set CODEWARDEN_MCP_ALLOWED_ROOTS');
    expect(scannerCalls).toEqual([]);
  });
});

describe('codewarden MCP server: scans without triage', () => {
  it('scan_repo scans the real path and returns redacted, unreviewed findings', async () => {
    const { call, scannerCalls, logs } = await connect();
    const result = await call('scan_repo', { path: '.' });
    expect(result.isError).toBe(false);
    const scan = parseScan(result.text);
    expect(scan.notice).toBe(UNTRUSTED_NOTICE);
    expect(scan).toMatchObject({ scanId: 'scan-1', mode: 'repository', complete: true });
    expect(scan.summary).toMatchObject({ total: 9, listed: 9 });
    expect(scan.triage.status).toBe('unavailable');
    expect(scan.triage.reason).toContain('ANTHROPIC_API_KEY');
    expect(scan.findings.every((finding) => finding.triage === null)).toBe(true);
    expect(scan.findings.map((finding) => finding.category).sort()).toEqual([
      'dependency',
      'dependency',
      'dependency',
      'dependency',
      'sast',
      'sast',
      'sast',
      'sast',
      'secret',
    ]);
    expect(scannerCalls.sort()).toEqual([
      `gitleaks in ${root}`,
      `osv-scanner in ${root}`,
      `semgrep in ${root}`,
    ]);
    expect(result.text).not.toContain(fixtureSecret());
    expect(result.text).toContain('[REDACTED');
    expect(logs.join('')).not.toContain(fixtureSecret());
    expect(logs.some((line) => line.includes('"event":"mcp.scan"'))).toBe(true);
  });

  it('scan_repo with triage off says so', async () => {
    const { call } = await connect({ env: { ANTHROPIC_API_KEY: FAKE_KEY } });
    const scan = parseScan((await call('scan_repo', { path: root, triage: false })).text);
    expect(scan.triage.status).toBe('not-requested');
  });

  it('scan_diff returns only the findings on the changed lines, from the only allowed root', async () => {
    const { call, scannerCalls } = await connect();
    const result = await call('scan_diff', { diff: SERVER_DIFF });
    expect(result.isError).toBe(false);
    const scan = parseScan(result.text);
    expect(scan.mode).toBe('diff');
    expect(scan.findings.map((f) => [f.ruleId, f.location.path, f.location.startLine])).toEqual([
      ['codewarden.javascript.sql-injection', 'src/server.js', 20],
    ]);
    expect(scan.findings.every((f) => f.inDiff)).toBe(true);
    expect(scannerCalls).toContain(`semgrep in ${root}`);
  });

  it('scan_diff needs repoPath when several roots are allowed, and refuses a diff without files', async () => {
    const { call, scannerCalls } = await connect({ roots: [root, otherRoot] });
    const ambiguous = await call('scan_diff', { diff: SERVER_DIFF });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain('repoPath is required');
    const empty = await call('scan_diff', { diff: 'not a diff', repoPath: root });
    expect(empty.isError).toBe(true);
    expect(empty.text).toContain('no file changes');
    expect(scannerCalls).toEqual([]);
    const ok = await call('scan_diff', { diff: SERVER_DIFF, repoPath: root });
    expect(parseScan(ok.text).findings).toHaveLength(1);
  });

  it('explain_finding returns a finding from an earlier scan in the same session', async () => {
    const { call } = await connect();
    const scan = parseScan((await call('scan_repo', { path: '.' })).text);
    const secret = scan.findings.find((finding) => finding.category === 'secret');
    expect(secret).toBeDefined();
    const result = await call('explain_finding', { findingId: secret?.id ?? '' });
    expect(result.isError).toBe(false);
    const explained = parseExplain(result.text);
    expect(explained.finding.id).toBe(secret?.id);
    expect(explained.triage).toBeNull();
    expect(explained.triageUnavailable).toContain('ANTHROPIC_API_KEY');
    expect(result.text).not.toContain(fixtureSecret());
  });

  it('explain_finding refuses an unknown id, and sessions do not share findings', async () => {
    const first = await connect();
    const scan = parseScan((await first.call('scan_repo', { path: '.' })).text);
    const id = scan.findings[0]?.id ?? '';
    const second = await connect();
    const result = await second.call('explain_finding', { findingId: id });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('run scan_repo or scan_diff first');
    expect((await first.call('explain_finding', { findingId: id })).isError).toBe(false);
  });
});

describe('codewarden MCP server: triage with a fake model', () => {
  const env = { ANTHROPIC_API_KEY: FAKE_KEY };

  it('triages every finding, never sends or returns the planted secret, and reports the spend', async () => {
    const sent: unknown[] = [];
    const { call, logs } = await connect({ env, createMessage: fakeModel(sent) });
    const result = await call('scan_repo', { path: '.' });
    const scan = parseScan(result.text);
    expect(sent).toHaveLength(9);
    expect(JSON.stringify(sent)).not.toContain(fixtureSecret());
    expect(scan.triage).toMatchObject({ status: 'run', calls: 9, model: 'claude-opus-5-5' });
    expect(scan.triage.costUsd).toBeGreaterThan(0);
    expect(scan.findings.every((f) => f.triage?.verdict === 'true_positive')).toBe(true);
    // The fake model "leaked" the secret into its reasoning; no output may carry it.
    expect(result.text).not.toContain(fixtureSecret());
    expect(scan.findings[0]?.triage?.reasoning).toContain('[REDACTED');
    expect(logs.join('')).not.toContain(fixtureSecret());
  });

  it('explain_finding returns the cached verdict without calling the model again', async () => {
    const sent: unknown[] = [];
    const { call } = await connect({ env, createMessage: fakeModel(sent) });
    const scan = parseScan((await call('scan_diff', { diff: SERVER_DIFF })).text);
    expect(sent).toHaveLength(1);
    const result = await call('explain_finding', { findingId: scan.findings[0]?.id ?? '' });
    const explained = parseExplain(result.text);
    expect(sent).toHaveLength(1);
    expect(explained.triage).toMatchObject({
      status: 'triaged',
      triagedBy: 'scan',
      verdict: { verdict: 'true_positive', attackScenario: VerdictReply.attackScenario },
    });
    expect(result.text).not.toContain(fixtureSecret());
  });

  it('explain_finding triages a finding the scan did not triage, once', async () => {
    const sent: unknown[] = [];
    const { call } = await connect({ env, createMessage: fakeModel(sent) });
    const scan = parseScan((await call('scan_repo', { path: '.', triage: false })).text);
    expect(sent).toHaveLength(0);
    const id = scan.findings[0]?.id ?? '';
    const first = parseExplain((await call('explain_finding', { findingId: id })).text);
    expect(sent).toHaveLength(1);
    expect(first.triage).toMatchObject({ status: 'triaged', triagedBy: 'explain' });
    const again = parseExplain((await call('explain_finding', { findingId: id })).text);
    expect(sent).toHaveLength(1);
    expect(again.triage?.verdict?.verdict).toBe('true_positive');
  });

  it('skips triage once the session budget is spent', async () => {
    const sent: unknown[] = [];
    const { call } = await connect({
      env: { ...env, CODEWARDEN_MCP_SESSION_BUDGET_USD: '0' },
      createMessage: fakeModel(sent),
    });
    const scan = parseScan((await call('scan_repo', { path: '.' })).text);
    expect(scan.triage.status).toBe('budget-spent');
    const explained = parseExplain(
      (await call('explain_finding', { findingId: scan.findings[0]?.id ?? '' })).text,
    );
    expect(explained.triageUnavailable).toContain('CODEWARDEN_MCP_SESSION_BUDGET_USD');
    expect(sent).toHaveLength(0);
  });

  it('runs one scan at a time per session, even when the client calls tools in parallel', async () => {
    const sent: unknown[] = [];
    const { call, concurrency } = await connect({ env, createMessage: fakeModel(sent) });
    const [repo, diff] = await Promise.all([
      call('scan_repo', { path: '.' }),
      call('scan_diff', { diff: SERVER_DIFF }),
    ]);
    expect(parseScan(repo.text).triage.status).toBe('run');
    expect(parseScan(diff.text).triage.status).toBe('run');
    expect(sent).toHaveLength(10);
    // One scan runs its three scanners at once; two scans never overlap.
    expect(concurrency.max).toBe(3);
  });
});

describe('codewarden MCP server: the Docker sandbox (injected runner)', () => {
  it('scans the allowed real directory as /src and maps findings back to repo-relative paths', async () => {
    const local = await connect();
    const localScan = parseScan((await local.call('scan_repo', { path: '.' })).text);

    const sent: unknown[] = [];
    const sandboxed = await connect({
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
      createMessage: fakeModel(sent),
      scanRoot: () => SANDBOX_SCAN_ROOT,
      runner: {
        // In the sandbox OSV-Scanner reports lockfiles under /src.
        served: {
          ...outputs,
          'osv-scanner': capture('osv-scanner.json').replaceAll('C:/scan-root', SANDBOX_SCAN_ROOT),
        },
      },
    });
    const result = await sandboxed.call('scan_repo', { path: '.' });
    const scan = parseScan(result.text);
    expect(sandboxed.targets).toEqual([root]);
    expect(sandboxed.scannerCalls.sort()).toEqual([
      'gitleaks in /src',
      'osv-scanner in /src',
      'semgrep in /src',
    ]);
    const where = (findings: typeof scan.findings) =>
      findings.map((f) => [f.id, f.location.path, f.location.startLine]);
    expect(where(scan.findings)).toEqual(where(localScan.findings));
    expect(scan.findings.some((f) => f.location.path.includes(SANDBOX_SCAN_ROOT))).toBe(false);
    // Triage reads code windows from the host directory, not from /src.
    expect(JSON.stringify(sent)).toContain('db.query(sql');
    expect(result.text).not.toContain(fixtureSecret());
  });
});

describe('codewarden MCP server: list_findings', () => {
  it('pages through every finding of a scan, and explain_finding accepts any of them', async () => {
    const { call } = await connect({
      runner: { served: { ...outputs, semgrep: manySastResults(150) } },
    });
    const scan = parseScan((await call('scan_repo', { path: '.', triage: false })).text);
    expect(scan.summary).toMatchObject({ total: 155, listed: 100 });
    expect(scan.findings).toHaveLength(100);
    expect(scan.summary.unlisted).toContain(`list_findings with scanId "${scan.scanId}"`);
    expect(scan.summary.unlisted).toContain('offset 100');

    const PageSchema = z.object({
      notice: z.string(),
      scanId: z.string(),
      total: z.number(),
      offset: z.number(),
      returned: z.number(),
      nextOffset: z.number().nullable(),
      findings: z.array(FindingSummarySchema),
    });
    const page = async (args: Record<string, unknown>) => {
      const result = await call('list_findings', args);
      expect(result.isError, result.text).toBe(false);
      expect(result.text).not.toContain(fixtureSecret());
      return PageSchema.parse(JSON.parse(result.text));
    };
    const first = await page({});
    expect(first).toMatchObject({
      notice: UNTRUSTED_NOTICE,
      scanId: scan.scanId,
      total: 155,
      offset: 0,
      returned: 100,
      nextOffset: 100,
    });
    expect(first.findings.map((f) => f.id)).toEqual(scan.findings.map((f) => f.id));
    const second = await page({ scanId: scan.scanId, offset: first.nextOffset });
    expect(second).toMatchObject({ offset: 100, returned: 55, nextOffset: null });
    const small = await page({ offset: 150, limit: 3 });
    expect(small).toMatchObject({ returned: 3, nextOffset: 153 });
    expect(await page({ offset: 500 })).toMatchObject({ returned: 0, nextOffset: null });

    const ids = [...first.findings, ...second.findings].map((f) => f.id);
    expect(new Set(ids).size).toBe(155);
    const last = second.findings.at(-1);
    expect(last).toBeDefined();
    const explained = await call('explain_finding', { findingId: last?.id ?? '' });
    expect(explained.isError).toBe(false);
    expect(parseExplain(explained.text).finding.id).toBe(last?.id);
  });

  it('lists the latest scan by default and keeps earlier scans by id', async () => {
    const { call } = await connect();
    const repo = parseScan((await call('scan_repo', { path: '.' })).text);
    const diff = parseScan((await call('scan_diff', { diff: SERVER_DIFF })).text);
    expect([repo.scanId, diff.scanId]).toEqual(['scan-1', 'scan-2']);
    const latest = z
      .looseObject({ scanId: z.string(), total: z.number() })
      .parse(JSON.parse((await call('list_findings', {})).text));
    expect(latest).toMatchObject({ scanId: 'scan-2', total: 1 });
    const earlier = z
      .looseObject({ scanId: z.string(), total: z.number(), mode: z.string() })
      .parse(JSON.parse((await call('list_findings', { scanId: 'scan-1' })).text));
    expect(earlier).toMatchObject({ scanId: 'scan-1', total: 9, mode: 'repository' });
  });

  it('refuses before any scan, and for a scan this session does not have', async () => {
    const first = await connect();
    const none = await first.call('list_findings', {});
    expect(none.isError).toBe(true);
    expect(none.text).toContain('run scan_repo or scan_diff first');
    await first.call('scan_repo', { path: '.' });
    const other = await connect();
    const missing = await other.call('list_findings', { scanId: 'scan-1' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('No scan scan-1 in this session');
    expect(other.scannerCalls).toEqual([]);
  });
});

/** A promise and its resolver. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('codewarden MCP server: cancellation', () => {
  it('a cancelled scan stops its scanners, and the next call runs', async () => {
    const hold = deferred();
    const cancelled: ScannerTool[] = [];
    const { call, scannerCalls, logs } = await connect({
      runner: { hold: hold.promise, cancelled },
    });
    const controller = new AbortController();
    const pending = call('scan_repo', { path: '.' }, { signal: controller.signal });
    await until(() => scannerCalls.length === 3);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await until(() => logs.some((line) => line.includes('"outcome":"cancelled"')));
    expect(cancelled.sort()).toEqual(['gitleaks', 'osv-scanner', 'semgrep']);
    expect(logs.join('')).not.toContain('"event":"mcp.scan"');

    // The session's queue moved on: the next scan runs (its scanners answer once released).
    hold.resolve();
    const next = await call('scan_repo', { path: '.' });
    expect(next.isError).toBe(false);
    expect(parseScan(next.text)).toMatchObject({ scanId: 'scan-1', complete: true });
  });

  it('a call cancelled while it waits behind another never runs its scanners', async () => {
    const hold = deferred();
    const { call, scannerCalls, logs } = await connect({ runner: { hold: hold.promise } });
    const first = call('scan_repo', { path: '.' });
    await until(() => scannerCalls.length === 3);
    const controller = new AbortController();
    const queued = call('scan_diff', { diff: SERVER_DIFF }, { signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toThrow();
    hold.resolve();
    expect((await first).isError).toBe(false);
    await until(() => logs.some((line) => line.includes('"outcome":"cancelled"')));
    expect(scannerCalls).toHaveLength(3);
  });

  it('a call cancelled during triage aborts the model request it is waiting on', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    // A model that answers only when its request is aborted, by failing it.
    const slowModel: CreateMessage = (_params, options) => {
      signals.push(options?.signal);
      return new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new Error('request aborted'));
        });
      });
    };
    const { call, logs } = await connect({
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
      createMessage: slowModel,
    });
    const controller = new AbortController();
    const pending = call('scan_diff', { diff: SERVER_DIFF }, { signal: controller.signal });
    await until(() => signals.length === 1);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await until(() => logs.some((line) => line.includes('"outcome":"cancelled"')));
    expect(signals[0]?.aborted).toBe(true);
    expect(logs.join('')).not.toContain('"outcome":"error"');
  });
});

describe('codewarden MCP server: progress', () => {
  it('reports each scanner starting and finishing when the client asks for progress', async () => {
    const { call } = await connect();
    const updates: Progress[] = [];
    const result = await call(
      'scan_repo',
      { path: '.' },
      { onprogress: (update) => updates.push(update) },
    );
    expect(result.isError).toBe(false);
    expect(updates.map((update) => update.progress)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(updates.every((update) => update.total === 7)).toBe(true);
    const messages = updates.map((update) => update.message ?? '');
    for (const tool of ['semgrep', 'gitleaks', 'osv-scanner']) {
      expect(messages).toContain(`${tool} started`);
    }
    expect(messages).toContain('semgrep finished: 4 findings');
    expect(messages.at(-1)).toBe('scanners finished: 9 findings');
  });

  it('sends no progress without a progress token', async () => {
    const { client, call } = await connect();
    const seen: string[] = [];
    client.fallbackNotificationHandler = (notification) => {
      seen.push(notification.method);
      return Promise.resolve();
    };
    await call('scan_repo', { path: '.' });
    expect(seen).not.toContain('notifications/progress');
  });
});

describe('codewarden MCP server: OpenAI under the lifetime cap (mocked usage, D77)', () => {
  const verdict = JSON.stringify({
    verdict: 'true_positive',
    severity: 'high',
    exploitability: 'exploitable',
    confidence: 'medium',
    reasoning: 'Input reaches the sink.',
    attackScenario: null,
    fix: null,
  });
  // Each call bills 4,000 input and 16,000 output tokens: about US$0.0084 on gpt-6-luna.
  const fakeOpenAI =
    (sent: unknown[]): CreateResponse =>
    (params) => {
      sent.push(params);
      return Promise.resolve({
        id: 'resp_fake',
        model: 'gpt-6-luna',
        status: 'completed',
        incomplete_details: null,
        output: [
          { type: 'message', content: [{ type: 'output_text', text: verdict }] } as {
            type: string;
          },
        ],
        usage: {
          input_tokens: 4000,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 16_000,
        },
      });
    };

  it('puts the used-up notice on the scan result and stops calling the model', async () => {
    const sent: unknown[] = [];
    const ledgerDir = mkdtempSync(join(tmpdir(), 'codewarden-mcp-ledger-'));
    const { call, logs } = await connect({
      env: {
        CODEWARDEN_TRIAGE_PROVIDER: 'openai',
        OPENAI_API_KEY: FAKE_KEY,
        CODEWARDEN_LIFETIME_BUDGET_USD: '0.02',
      },
      createResponse: fakeOpenAI(sent),
      spendLedger: createFileSpendLedger({ path: join(ledgerDir, 'spend-ledger.jsonl') }),
    });
    const result = await call('scan_repo', { path: '.' });
    const scan = JSON.parse(result.text) as {
      budgetNotice?: string;
      triage: { provider: string; lifetimeBudget?: { exhausted: boolean; limitUsd: number } };
    };
    expect(sent).toHaveLength(2);
    expect(scan.budgetNotice).toBe(
      "codewarden's OpenAI triage budget (US$0.02 lifetime) is used up; findings below are unreviewed scanner output.",
    );
    expect(scan.triage).toMatchObject({
      provider: 'openai',
      lifetimeBudget: { exhausted: true, limitUsd: 0.02 },
    });
    expect(logs.join('')).toContain('triage.budget_exhausted');
  });

  it('says which key is missing when the OpenAI provider has none', async () => {
    const { call } = await connect({ env: { CODEWARDEN_TRIAGE_PROVIDER: 'openai' } });
    const scan = JSON.parse((await call('scan_repo', { path: '.' })).text) as {
      triage: { status: string; reason: string };
    };
    expect(scan.triage.status).toBe('unavailable');
    expect(scan.triage.reason).toContain('OPENAI_API_KEY');
  });
});
