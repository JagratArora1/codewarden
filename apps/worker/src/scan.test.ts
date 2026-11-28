import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createFileSpendLedger,
  ScannerRunError,
  type ApiMessage,
  type CreateMessage,
  type ScannerRunner,
  type ScannerTool,
} from '@codewarden/core';
import type { ReviewRequest } from '@codewarden/github-app';
import {
  fixtureSecret,
  withFixtureSecret,
} from '../../../packages/core/src/test-support/fixture-secret.js';
import { checkoutPullRequest } from './checkout.js';
import { readStoredReport, REPORT_FILE, scanPullRequest } from './scan.js';
import { TRIAGE_FILE, triagePullRequest } from './triage.js';

const CORE_FIXTURES = new URL('../../../packages/core/src/fixtures/', import.meta.url);
const capture = (file: string): string =>
  readFileSync(new URL(`scanner-output/${file}`, CORE_FIXTURES), 'utf8');
const VERSIONS: Record<ScannerTool, string> = {
  semgrep: '1.184.0',
  gitleaks: '8.30.1',
  'osv-scanner': '2.7.0',
};
const backslash = String.fromCharCode(92);
// Semgrep ran on Windows when captured: make its relative paths portable.
const SEMGREP = capture('semgrep.sarif').replaceAll(
  `src${backslash}${backslash}server.js`,
  'src/server.js',
);

/** Replays the real scanner output captured from core's fixture app (no scanners needed). */
function replayRunner(failing: readonly ScannerTool[] = []): ScannerRunner {
  return {
    run: (command, { cwd }) => {
      const { tool } = command;
      if (failing.includes(tool)) return Promise.reject(new ScannerRunError(tool, 'spawn-failed'));
      const stdout =
        tool === 'semgrep'
          ? SEMGREP
          : tool === 'gitleaks'
            ? withFixtureSecret(capture('gitleaks.sarif'))
            : existsSync(join(cwd, 'package-lock.json'))
              ? capture('osv-scanner.json').replaceAll(
                  'C:/scan-root',
                  cwd.replaceAll(backslash, '/'),
                )
              : '{"results":[]}';
      return Promise.resolve({
        tool,
        exitCode: command.okExitCodes[0] ?? 0,
        stdout,
        stderrTail: '',
        durationMs: 1,
      });
    },
    version: (tool) => Promise.resolve(VERSIONS[tool]),
  };
}

function fixtureGit(cwd: string, args: readonly string[]): string {
  const config = join(tmpdir(), 'codewarden-empty-gitconfig');
  writeFileSync(config, '');
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

let remote = '';
const commits = { empty: '', lockfile: '', change: '' };

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), 'codewarden-scan-fixture-'));
  const src = join(root, 'src');
  fixtureGit(root, ['init', '-q', src]);
  const commit = (message: string): string => {
    fixtureGit(src, ['add', '-A']);
    fixtureGit(src, ['commit', '-q', '-m', message]);
    return fixtureGit(src, ['rev-parse', 'HEAD']);
  };
  writeFileSync(join(src, 'README.md'), '# demo\n');
  commits.empty = commit('empty');
  const lockfile = readFileSync(new URL('vulnerable-app/package-lock.json', CORE_FIXTURES), 'utf8');
  writeFileSync(join(src, 'package-lock.json'), lockfile);
  commits.lockfile = commit('lockfile');
  // The PR: application code with a planted secret, and a lockfile change.
  mkdirSync(join(src, 'src'));
  mkdirSync(join(src, 'config'));
  writeFileSync(
    join(src, 'src', 'server.js'),
    readFileSync(new URL('vulnerable-app/src/server.js', CORE_FIXTURES), 'utf8'),
  );
  writeFileSync(
    join(src, 'config', 'credentials.local.js'),
    [
      "'use strict';",
      '// fake',
      '// fake',
      `module.exports = { API_TOKEN: '${fixtureSecret()}' };`,
      '',
    ].join('\n'),
  );
  writeFileSync(join(src, 'package-lock.json'), `${lockfile}\n`);
  commits.change = commit('change');
  const bare = join(root, 'remote.git');
  fixtureGit(root, ['clone', '-q', '--bare', src, bare]);
  fixtureGit(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  remote = pathToFileURL(bare).href;
}, 60_000);

async function workspaceFor(
  baseSha: string,
): Promise<{ request: ReviewRequest; workspace: string; diffBase: string }> {
  const request: ReviewRequest = {
    deliveryId: 'delivery-1',
    installationId: 99,
    repositoryId: 42,
    repositoryFullName: 'octo-org/demo-repo',
    repositoryPrivate: true,
    pullNumber: 7,
    action: 'opened',
    headSha: commits.change,
    baseSha,
    fromFork: false,
  };
  const { workspace, diffBase } = await checkoutPullRequest(request, {
    workspaceRoot: mkdtempSync(join(tmpdir(), 'codewarden-scan-workspaces-')),
    token: () => Promise.resolve('unused'),
    limits: { maxFiles: 1000, maxBytes: 50_000_000, timeoutMs: 30_000 },
    remoteUrl: () => remote,
  });
  return { request, workspace, diffBase };
}

const scanDeps = (failing: readonly ScannerTool[] = []) => ({
  scannerFor: (dir: string) => ({ runner: replayRunner(failing), root: dir }),
  gitTimeoutMs: 30_000,
});

describe('scanPullRequest', { timeout: 60_000 }, () => {
  it('keeps findings on added lines and drops dependency findings the base already has', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.lockfile);
    const result = await scanPullRequest({ request, workspace, diffBase }, scanDeps());
    const { report, secrets } = await readStoredReport(workspace, result.reportId);
    const categories = new Set(report.findings.map((finding) => finding.category));
    expect(categories).toEqual(new Set(['sast', 'secret']));
    expect(result).toEqual({
      reportId: REPORT_FILE,
      findingCount: report.findings.length,
      complete: true,
      failedScanners: [],
    });
    expect(report.changedFiles.map((file) => file.path).sort()).toEqual([
      'config/credentials.local.js',
      'package-lock.json',
      'src/server.js',
    ]);
    // The raw secret is only in the secrets file, never in the report.
    expect(readFileSync(join(workspace, REPORT_FILE), 'utf8')).not.toContain(fixtureSecret());
    expect(secrets.map((secret) => secret.value)).toContain(fixtureSecret());
  });

  it('keeps dependency findings the PR brings', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.empty);
    await scanPullRequest({ request, workspace, diffBase }, scanDeps());
    const { report } = await readStoredReport(workspace, REPORT_FILE);
    expect(report.findings.some((finding) => finding.category === 'dependency')).toBe(true);
  });

  it('runs the scanners in the root their runner sees (/src in the sandbox)', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.lockfile);
    const seen: string[] = [];
    const replay = replayRunner();
    const runner = {
      run: (command: Parameters<typeof replay.run>[0], options: { cwd: string }) => {
        seen.push(options.cwd);
        return replay.run(command, options);
      },
      version: (tool: Parameters<typeof replay.version>[0]) => replay.version(tool),
    };
    await scanPullRequest(
      { request, workspace, diffBase },
      { scannerFor: () => ({ runner, root: '/sandbox-root' }), gitTimeoutMs: 30_000 },
    );
    expect(new Set(seen)).toEqual(new Set(['/sandbox-root']));
  });

  it('reports an incomplete scan and names the scanner that failed', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.lockfile);
    const result = await scanPullRequest({ request, workspace, diffBase }, scanDeps(['semgrep']));
    expect(result.complete).toBe(false);
    expect(result.failedScanners).toEqual(['semgrep']);
  });
});

describe('triagePullRequest', { timeout: 60_000 }, () => {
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

  it('skips triage without Anthropic credentials, so the review posts unreviewed findings', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.lockfile);
    const { reportId } = await scanPullRequest({ request, workspace, diffBase }, scanDeps());
    const sent: unknown[] = [];
    const result = await triagePullRequest(
      { request, workspace, reportId },
      { env: {}, createMessage: fakeModel(sent) },
    );
    expect(result).toEqual({
      status: 'skipped',
      triagedCount: 0,
      costUsd: 0,
      budgetExhausted: false,
    });
    expect(sent).toEqual([]);
    expect(JSON.parse(readFileSync(join(workspace, TRIAGE_FILE), 'utf8'))).toEqual({
      status: 'skipped',
      reason: 'no-credentials',
    });
  });

  it('never triages a PR from a fork, even with credentials and budget (D85)', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.lockfile);
    const scan = await scanPullRequest({ request, workspace, diffBase }, scanDeps());
    expect(scan.findingCount).toBeGreaterThan(0);
    const sent: unknown[] = [];
    const result = await triagePullRequest(
      { request: { ...request, fromFork: true }, workspace, reportId: scan.reportId },
      {
        env: {
          CODEWARDEN_TRIAGE_PROVIDER: 'openai',
          OPENAI_API_KEY: ['sk', 'test', 'not-a-key'].join('-'),
        },
        createResponse: (params) => {
          sent.push(params);
          return Promise.reject(new Error('a fork PR must not reach the model'));
        },
        usage: {
          budget: () => Promise.reject(new Error('a fork PR must not look up the budget')),
          record: () => Promise.reject(new Error('nothing to record')),
        },
      },
    );
    expect(result).toEqual({
      status: 'skipped',
      triagedCount: 0,
      costUsd: 0,
      budgetExhausted: false,
    });
    expect(sent).toEqual([]);
    expect(JSON.parse(readFileSync(join(workspace, TRIAGE_FILE), 'utf8'))).toEqual({
      status: 'skipped',
      reason: 'fork',
      provider: 'openai',
    });
  });

  it('triages every finding without ever sending the planted secret', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.lockfile);
    const scan = await scanPullRequest({ request, workspace, diffBase }, scanDeps());
    const sent: unknown[] = [];
    const env = { ANTHROPIC_API_KEY: ['sk', 'ant', 'test', 'not-a-key'].join('-') };
    const result = await triagePullRequest(
      { request, workspace, reportId: scan.reportId },
      { env, createMessage: fakeModel(sent) },
    );
    expect(result).toMatchObject({
      status: 'run',
      triagedCount: scan.findingCount,
      budgetExhausted: false,
    });
    expect(sent).toHaveLength(scan.findingCount);
    expect(JSON.stringify(sent)).not.toContain(fixtureSecret());
    const stored = JSON.parse(readFileSync(join(workspace, TRIAGE_FILE), 'utf8')) as {
      status: string;
      results: { status: string }[];
    };
    expect(stored.status).toBe('run');
    expect(stored.results).toHaveLength(scan.findingCount);
  });

  it('triages with OpenAI under the lifetime cap and audits the first exhaustion once (D77)', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.lockfile);
    const scan = await scanPullRequest({ request, workspace, diffBase }, scanDeps());
    const ledgerDir = mkdtempSync(join(tmpdir(), 'codewarden-worker-ledger-'));
    const audits: { action: string; details: unknown }[] = [];
    const deps = {
      env: {
        CODEWARDEN_TRIAGE_PROVIDER: 'openai',
        OPENAI_API_KEY: ['sk', 'test', 'not-a-key'].join('-'),
        // Smaller than any call's worst case: every call is refused before it is sent.
        CODEWARDEN_LIFETIME_BUDGET_USD: '0.000001',
      },
      createResponse: () => Promise.reject(new Error('the cap must stop every call')),
      spendLedger: createFileSpendLedger({ path: join(ledgerDir, 'spend-ledger.jsonl') }),
      audit: {
        record: (entry: { action: string; details: unknown }) => {
          audits.push(entry);
          return Promise.resolve();
        },
      },
    };
    const result = await triagePullRequest({ request, workspace, reportId: scan.reportId }, deps);
    expect(result).toMatchObject({ status: 'run', triagedCount: 0, budgetExhausted: true });
    const stored = JSON.parse(readFileSync(join(workspace, TRIAGE_FILE), 'utf8')) as {
      provider: string;
      lifetimeBudget: { exhausted: boolean; limitUsd: number };
      results: { status: string; note: string }[];
    };
    expect(stored.provider).toBe('openai');
    expect(stored.lifetimeBudget).toMatchObject({ exhausted: true, limitUsd: 0.000001 });
    expect(stored.results.length).toBeGreaterThan(0);
    for (const item of stored.results) {
      expect(item).toMatchObject({
        status: 'needs-human',
        note: 'the lifetime triage budget is used up',
      });
    }
    const exhausted = () => audits.filter((entry) => entry.action === 'triage.budget_exhausted');
    expect(exhausted()).toHaveLength(1);
    expect(exhausted()[0]?.details).toMatchObject({ provider: 'openai', limitUsd: 0.000001 });
    await triagePullRequest({ request, workspace, reportId: scan.reportId }, deps);
    expect(exhausted()).toHaveLength(1);
  });

  it('skips triage once the daily budget of the installation is spent', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.lockfile);
    const scan = await scanPullRequest({ request, workspace, diffBase }, scanDeps());
    const sent: unknown[] = [];
    const usage = {
      budget: () => Promise.resolve({ dailyBudgetUsd: 5, spentTodayUsd: 5 }),
      record: () => Promise.reject(new Error('nothing to record')),
    };
    const result = await triagePullRequest(
      { request, workspace, reportId: scan.reportId },
      {
        env: { ANTHROPIC_API_KEY: ['sk', 'ant', 'test', 'x'].join('-') },
        createMessage: fakeModel(sent),
        usage,
      },
    );
    expect(result).toEqual({
      status: 'skipped',
      triagedCount: 0,
      costUsd: 0,
      budgetExhausted: true,
    });
    expect(sent).toEqual([]);
    expect(JSON.parse(readFileSync(join(workspace, TRIAGE_FILE), 'utf8'))).toEqual({
      status: 'skipped',
      reason: 'daily-budget',
    });
  });

  it('records the run in the usage ledger and the audit log', async () => {
    const { request, workspace, diffBase } = await workspaceFor(commits.lockfile);
    const scan = await scanPullRequest({ request, workspace, diffBase }, scanDeps());
    const recorded: {
      installation: unknown;
      entry: { costUsd: number; inputTokens: number; cacheReadTokens: number };
    }[] = [];
    const audited: { action: string; details: Record<string, unknown> }[] = [];
    const usage = {
      budget: () => Promise.resolve({ dailyBudgetUsd: 5, spentTodayUsd: 1 }),
      record: (
        installation: unknown,
        entry: { costUsd: number; inputTokens: number; cacheReadTokens: number },
      ) => {
        recorded.push({ installation, entry });
        return Promise.resolve();
      },
    };
    const audit = {
      record: (entry: { action: string; details: Record<string, unknown> }) => {
        audited.push(entry);
        return Promise.resolve();
      },
    };
    const result = await triagePullRequest(
      { request, workspace, reportId: scan.reportId },
      {
        env: { ANTHROPIC_API_KEY: ['sk', 'ant', 'test', 'x'].join('-') },
        createMessage: fakeModel([]),
        usage,
        audit,
      },
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.installation).toEqual({
      githubInstallationId: 99,
      accountLogin: 'octo-org',
      accountType: 'User',
    });
    expect(recorded[0]?.entry).toMatchObject({
      costUsd: result.costUsd,
      inputTokens: 100 * scan.findingCount,
      cacheReadTokens: 900 * scan.findingCount,
    });
    expect(audited.map((entry) => entry.action)).toEqual(['triage.run']);
    expect(audited[0]?.details).toMatchObject({ calls: scan.findingCount });
  });

  it('refuses a report reference that is not its own file', async () => {
    const { request, workspace } = await workspaceFor(commits.lockfile);
    await expect(
      triagePullRequest({ request, workspace, reportId: '../../etc/passwd' }, { env: {} }),
    ).rejects.toThrow('the scan report is missing or unreadable');
  });
});
