import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFileSpendLedger,
  createLocalRunner,
  FindingSchema,
  readSarif,
  SarifLogSchema,
  type ApiMessage,
  type CreateMessage,
  type CreateResponse,
  type ScannerBinary,
  type ScannerTool,
} from '@codewarden/core';
import { createScanHandler, type ScanHandlerDeps } from './scan.js';
import type { ScanOptions } from './options.js';
// Test-only helpers from core's sources (not part of its public API).
import { fixtureSecret, withFixtureSecret } from '../../core/src/test-support/fixture-secret.js';

// End-to-end: the real scan handler, local runner, adapters and renderers, with fake scanner
// processes that replay the real output captured from core's fixture app.
const CORE_FIXTURES = new URL('../../core/src/fixtures/', import.meta.url);
const FAKE = fileURLToPath(new URL('fake-scanner/fake-scanner.mjs', CORE_FIXTURES));
const capture = (file: string): string =>
  readFileSync(new URL(`scanner-output/${file}`, CORE_FIXTURES), 'utf8');
const VERSIONS: Record<ScannerTool, string> = {
  semgrep: '1.184.0',
  gitleaks: '8.30.1',
  'osv-scanner': '2.7.0',
};

// Each test spawns several scanner processes; leave room for a busy machine.
const E2E = { timeout: 30_000 };

let root: string;
let replays: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'codewarden-cli-root-'));
  replays = mkdtempSync(join(tmpdir(), 'codewarden-cli-replays-'));
  mkdirSync(join(root, 'src'));
  const backslash = String.fromCharCode(92);
  // Semgrep ran on Windows: make its relative paths portable for this test.
  const semgrep = capture('semgrep.sarif').replaceAll(
    `src${backslash}${backslash}server.js`,
    'src/server.js',
  );
  // OSV-Scanner reports absolute lockfile paths: point them at this test's root.
  const osv = capture('osv-scanner.json').replaceAll(
    'C:/scan-root',
    root.replaceAll(backslash, '/'),
  );
  writeFileSync(join(replays, 'semgrep.sarif'), semgrep);
  writeFileSync(join(replays, 'gitleaks.sarif'), withFixtureSecret(capture('gitleaks.sarif')));
  writeFileSync(join(replays, 'osv-scanner.json'), osv);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(replays, { recursive: true, force: true });
});

const replay = (tool: ScannerTool, file: string, ...flags: string[]): ScannerBinary => ({
  command: process.execPath,
  prefixArgs: [
    FAKE,
    '--fake-mode=file',
    `--fake-file=${join(replays, file)}`,
    `--fake-version=${VERSIONS[tool]}`,
    ...flags,
  ],
});

function run(
  target: string,
  options: Partial<ScanOptions> = {},
  overrides: Partial<Record<ScannerTool, ScannerBinary>> = {},
  env = {},
  createMessage?: CreateMessage,
  extra: Partial<ScanHandlerDeps> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const handler = createScanHandler({
    env,
    cwd: root,
    createRunner: () =>
      createLocalRunner({
        binaries: {
          semgrep: replay('semgrep', 'semgrep.sarif'),
          gitleaks: replay('gitleaks', 'gitleaks.sarif'),
          // OSV-Scanner exits 1 when it finds vulnerabilities.
          'osv-scanner': replay('osv-scanner', 'osv-scanner.json', '--fake-exit=1'),
          ...overrides,
        },
      }),
    writeOut: (text) => out.push(text),
    writeErr: (text) => err.push(text),
    ...(createMessage === undefined ? {} : { createMessage }),
    ...extra,
  });
  const full: ScanOptions = {
    format: 'text',
    triage: false,
    failOn: 'high',
    scanners: ['semgrep', 'gitleaks', 'osv-scanner'],
    honourSuppressions: false,
    ...options,
  };
  return handler(target, full).then((code) => ({ code, out: out.join(''), err: err.join('') }));
}

describe('codewarden scan <directory>', E2E, () => {
  it('prints every finding, most severe first, and exits 1 for findings at --fail-on high', async () => {
    const { code, out, err } = await run('.');
    expect(code).toBe(1);
    expect(err).toBe('');
    expect(out).toContain(
      'HIGH     src/server.js:20:14  Request input reaches the text of a SQL query',
    );
    expect(out).toContain('HIGH     config/credentials.local.js:4  ');
    expect(out).toContain('lodash@4.17.20 (fixed in 4.17.21)');
    expect(out).toContain('9 findings: 6 high, 2 medium, 1 low.');
    expect(out).toContain(
      'Scanners: semgrep 1.184.0 (4 found), gitleaks 8.30.1 (1 found), osv-scanner 2.7.0 (4 found).',
    );
    expect(out.indexOf('HIGH')).toBeLessThan(out.indexOf('MEDIUM'));
  });

  it('exits 0 when nothing reaches the threshold, or with --fail-on never', async () => {
    expect((await run('.', { failOn: 'critical' })).code).toBe(0);
    expect((await run('.', { failOn: 'never' })).code).toBe(0);
    expect((await run('.', { failOn: 'low' })).code).toBe(1);
  });

  it('runs scan-only, and says so, when there are no Anthropic credentials', async () => {
    const { err, out } = await run('.', { triage: true });
    expect(err).toMatch(/no Anthropic credentials \(ANTHROPIC_API_KEY\), so triage is skipped/u);
    expect(out).not.toContain('Triage:');
  });

  it('writes JSON with schema-valid findings and scanner summaries', async () => {
    const { code, out } = await run('.', { format: 'json' });
    expect(code).toBe(1);
    const document = JSON.parse(out) as {
      complete: boolean;
      findings: unknown[];
      scanners: { tool: string; version: string }[];
      summary: { total: number };
    };
    expect(document.complete).toBe(true);
    expect(document.summary.total).toBe(9);
    for (const finding of document.findings) FindingSchema.parse(finding);
    expect(document.scanners.map((s) => `${s.tool} ${s.version}`)).toEqual([
      'semgrep 1.184.0',
      'gitleaks 8.30.1',
      'osv-scanner 2.7.0',
    ]);
  });

  it('writes SARIF that validates against the SARIF schema and reads back', async () => {
    const { out } = await run('.', { format: 'sarif' });
    const parsed = SarifLogSchema.safeParse(JSON.parse(out));
    expect(parsed.success).toBe(true);
    const back = readSarif(out, { root });
    expect(back.skipped).toEqual([]);
    expect(back.records).toHaveLength(9);
    expect(back.records.map((r) => r.location.path)).toContain('src/server.js');
  });

  it('never prints the planted secret, in any format or on stderr', async () => {
    for (const format of ['text', 'json', 'sarif'] as const) {
      const { out, err } = await run('.', { format, triage: true });
      expect(out).not.toContain(fixtureSecret());
      expect(err).not.toContain(fixtureSecret());
    }
  });

  it('runs only the scanners asked for', async () => {
    const { out } = await run('.', { scanners: ['semgrep'] });
    expect(out).toContain('4 findings');
    expect(out).toContain('Scanners: semgrep 1.184.0 (4 found).');
  });
});

describe('codewarden scan <diff>', E2E, () => {
  it('reports only findings on changed lines', async () => {
    const diff = join(replays, 'change.diff');
    writeFileSync(
      diff,
      [
        'diff --git a/src/server.js b/src/server.js',
        '--- a/src/server.js',
        '+++ b/src/server.js',
        '@@ -20 +20 @@',
        '-    db.query(x);',
        '+    db.query(sql, (err, rows) => res.end(JSON.stringify(rows)));',
        '',
      ].join('\n'),
    );
    const { code, out } = await run(diff, { format: 'json' });
    const document = JSON.parse(out) as {
      diffMode: boolean;
      findings: { ruleId: string; inDiff: boolean }[];
    };
    expect(code).toBe(1);
    expect(document.diffMode).toBe(true);
    expect(document.findings.map((f) => [f.ruleId, f.inDiff])).toEqual([
      ['codewarden.javascript.sql-injection', true],
    ]);
  });

  it('says so when nothing in the diff has a finding, and exits 0', async () => {
    const diff = join(replays, 'docs.diff');
    writeFileSync(
      diff,
      ['--- a/README.md', '+++ b/README.md', '@@ -1 +1 @@', '-old', '+new', ''].join('\n'),
    );
    const { code, out } = await run(diff);
    expect(code).toBe(0);
    expect(out).toContain('No findings in the changed lines.');
  });
});

describe('codewarden scan failures', E2E, () => {
  it('exits 2 and says the scan is incomplete when a scanner fails, even with findings', async () => {
    const broken = {
      gitleaks: {
        command: process.execPath,
        prefixArgs: [FAKE, '--fake-mode=stderr', '--fake-exit=3', '--fake-version=8.30.1'],
      },
    };
    const { code, out, err } = await run('.', {}, broken);
    expect(code).toBe(2);
    expect(err).toContain('codewarden: gitleaks exited with code 3');
    expect(out).toContain('gitleaks FAILED');
    expect(out).toContain('The scan is INCOMPLETE');
  });

  it('exits 2 for a target that does not exist', async () => {
    const { code, err } = await run('no-such-dir');
    expect(code).toBe(2);
    expect(err).toBe('codewarden scan: no-such-dir does not exist\n');
  });

  it('exits 2 for invalid configuration, naming the variable but not its value', async () => {
    const { code, err } = await run('.', {}, {}, { CODEWARDEN_SCAN_TIMEOUT_SECONDS: '5' });
    expect(code).toBe(2);
    expect(err).toContain('CODEWARDEN_SCAN_TIMEOUT_SECONDS');
  });

  it('escapes a hostile target name in error messages', async () => {
    const { err } = await run(`evil${String.fromCharCode(27)}[2J`);
    expect(err).toContain('evil\\u{1b}[2J does not exist');
  });
});

describe('codewarden scan with triage (fake model)', E2E, () => {
  // Assembled at runtime; never a real key. The fake client never calls the network.
  const env = { ANTHROPIC_API_KEY: ['sk', 'ant', 'test', 'not-a-key'].join('-') };
  const falsePositive = JSON.stringify({
    verdict: 'false_positive',
    severity: 'info',
    exploitability: 'not_exploitable',
    confidence: 'high',
    reasoning: 'The value is a constant.',
    attackScenario: null,
    fix: null,
  });
  const fakeModel =
    (sent: unknown[]): CreateMessage =>
    (params) => {
      sent.push(params);
      const reply: ApiMessage = {
        id: 'msg_fake',
        model: params.model,
        stop_reason: 'end_turn',
        stop_details: null,
        content: [{ type: 'text', text: falsePositive } as { type: string }],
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

  beforeAll(() => {
    // Real files behind the replayed findings, so code windows (and their redaction) are exercised.
    mkdirSync(join(root, 'config'), { recursive: true });
    writeFileSync(
      join(root, 'config', 'credentials.local.js'),
      [
        "'use strict';",
        '// fake',
        '// fake',
        `module.exports = { API_TOKEN: '${fixtureSecret()}' };`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'src', 'server.js'),
      readFileSync(new URL('vulnerable-app/src/server.js', CORE_FIXTURES), 'utf8'),
    );
  });

  it('never sends the planted secret to the model', async () => {
    const sent: unknown[] = [];
    await run('.', { triage: true }, {}, env, fakeModel(sent));
    expect(sent).toHaveLength(9);
    expect(JSON.stringify(sent)).not.toContain(fixtureSecret());
    expect(JSON.stringify(sent)).toContain('[REDACTED:github-pat:');
  });

  it('shows each verdict and a cost and latency summary, with the model and effort asked for', async () => {
    const sent: { model: string; output_config?: { effort?: string } }[] = [];
    const { out } = await run(
      '.',
      { triage: true, model: 'claude-sonnet-5-5', effort: 'low' },
      {},
      env,
      fakeModel(sent),
    );
    expect(sent[0]).toMatchObject({ model: 'claude-sonnet-5-5', output_config: { effort: 'low' } });
    expect(out).toContain(
      'Triage: false_positive · severity info · not_exploitable · confidence high · likely false positive',
    );
    expect(out).toContain('kept visible: cannot be dismissed');
    expect(out).toMatch(
      /Triage: claude-sonnet-5-5, effort low, prompt [0-9a-f]{12}: 9 call\(s\), \$[0-9.]+ at API list prices, median latency [0-9.]+ s, cache hits 90%\./u,
    );
  });

  it('gates --fail-on on triaged severities but never lets a secret be dismissed', async () => {
    expect((await run('.', { triage: true }, {}, env, fakeModel([]))).code).toBe(1);
    const withoutSecrets = await run(
      '.',
      { triage: true, scanners: ['semgrep', 'osv-scanner'] },
      {},
      env,
      fakeModel([]),
    );
    expect(withoutSecrets.code).toBe(0);
  });

  it('includes the triage results in JSON output', async () => {
    const { out } = await run('.', { triage: true, format: 'json' }, {}, env, fakeModel([]));
    const document = JSON.parse(out) as {
      triage: { status: string; calls: number; results: unknown[] };
    };
    expect(document.triage).toMatchObject({ status: 'run', calls: 9 });
    expect(document.triage.results).toHaveLength(9);
  });
});

describe('codewarden scan with OpenAI under the lifetime cap (mocked usage, D77)', E2E, () => {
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
        model: params.model ?? 'gpt-6-luna',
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
  const env = (limit: string) => ({
    CODEWARDEN_TRIAGE_PROVIDER: 'openai',
    OPENAI_API_KEY: ['sk', 'test', 'not-a-key'].join('-'),
    CODEWARDEN_LIFETIME_BUDGET_USD: limit,
  });
  const ledgerPath = () =>
    join(mkdtempSync(join(tmpdir(), 'codewarden-cli-ledger-')), 'spend-ledger.jsonl');

  it('says first in the summary that the budget is used up, and shows what is left', async () => {
    const sent: unknown[] = [];
    const spendLedger = createFileSpendLedger({ path: ledgerPath() });
    const { out } = await run('.', { triage: true }, {}, env('0.02'), undefined, {
      createResponse: fakeOpenAI(sent),
      spendLedger,
    });
    expect(sent).toHaveLength(2);
    const summary = out.slice(out.indexOf('NOTICE: '));
    expect(summary.split('\n')[0]).toBe(
      "NOTICE: codewarden's OpenAI triage budget (US$0.02 lifetime) is used up; findings below are unreviewed scanner output.",
    );
    expect(out).toContain('the lifetime triage budget is used up');
    expect(out).toMatch(/Lifetime OpenAI triage budget: US\$0\.00[0-9]{2} of US\$0\.02 left\./u);
    expect((await spendLedger.totals('openai')).committedUsd).toBeLessThanOrEqual(0.02);
  });

  it('warns from 80% spent, on stderr for JSON output and in the document', async () => {
    const spendLedger = createFileSpendLedger({ path: ledgerPath() });
    const earlier = await spendLedger.reserve({
      provider: 'openai',
      model: 'gpt-6-luna',
      source: 'eval',
      usd: 0.85,
      limitUsd: 1,
    });
    if (!earlier.ok) throw new Error('could not seed the ledger');
    await spendLedger.settle(earlier.id, {
      model: 'gpt-6-luna',
      usd: 0.85,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    });
    const { out, err } = await run('.', { triage: true, format: 'json' }, {}, env('1'), undefined, {
      createResponse: fakeOpenAI([]),
      spendLedger,
    });
    expect(err).toMatch(
      /codewarden: codewarden's OpenAI triage budget \(US\$1 lifetime\) is 9[0-9]% spent: US\$0\.0[0-9] left\./u,
    );
    const document = JSON.parse(out) as {
      triage: { provider: string; lifetimeBudget: { limitUsd: number; notice: string } };
    };
    expect(document.triage.provider).toBe('openai');
    expect(document.triage.lifetimeBudget.limitUsd).toBe(1);
    expect(document.triage.lifetimeBudget.notice).toMatch(/spent: US\$/u);
  });

  it('refuses a Claude --model when the provider is OpenAI, before scanning', async () => {
    const { code, err } = await run('.', { triage: true, model: 'claude-opus-5-5' }, {}, env('1'));
    expect(code).toBe(2);
    expect(err).toContain(
      '--model claude-opus-5-5 is not a model of the configured provider, OpenAI',
    );
  });
});
