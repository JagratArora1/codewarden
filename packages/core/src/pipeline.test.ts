import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FindingSchema,
  parseUnifiedDiff,
  scanDirectory,
  ScanCancelledError,
  ScannerRunError,
  secretMarker,
  type ScannerRunner,
  type ScanProgressEvent,
  type ScannerTool,
} from './index.js';
import {
  FIXTURE_SECRET_PLACEHOLDER,
  fixtureSecret,
  withFixtureSecret,
} from './test-support/fixture-secret.js';

const capture = (file: string): string =>
  readFileSync(new URL(`./fixtures/scanner-output/${file}`, import.meta.url), 'utf8');
const ROOT = 'C:\\scan-root';
const VERSIONS: Record<ScannerTool, string> = {
  semgrep: '1.184.0',
  gitleaks: '8.30.1',
  'osv-scanner': '2.7.0',
};

/** An in-memory runner that serves prepared scanner output (or fails) per tool. */
function fakeRunner(
  outputs: Partial<Record<ScannerTool, string | Error>>,
  calls: string[] = [],
): ScannerRunner {
  return {
    version: (tool) => Promise.resolve(VERSIONS[tool]),
    run: (command, options) => {
      calls.push(`${command.tool} in ${options.cwd}`);
      const output = outputs[command.tool];
      if (output === undefined) return Promise.reject(new Error(`no output for ${command.tool}`));
      if (output instanceof Error) return Promise.reject(output);
      return Promise.resolve({
        tool: command.tool,
        exitCode: 0,
        stdout: output,
        stderrTail: '',
        durationMs: 5,
      });
    },
  };
}

const captured = (): Record<ScannerTool, string> => ({
  semgrep: capture('semgrep.sarif'),
  gitleaks: withFixtureSecret(capture('gitleaks.sarif')),
  'osv-scanner': capture('osv-scanner.json'),
});

describe('scanDirectory', () => {
  it('runs every scanner in the root and returns schema-valid findings, most severe first', async () => {
    const calls: string[] = [];
    const report = await scanDirectory({ root: ROOT, runner: fakeRunner(captured(), calls) });
    expect(calls.sort()).toEqual([
      `gitleaks in ${ROOT}`,
      `osv-scanner in ${ROOT}`,
      `semgrep in ${ROOT}`,
    ]);
    expect(report.complete).toBe(true);
    expect(report.findings).toHaveLength(9);
    for (const finding of report.findings) expect(FindingSchema.parse(finding)).toEqual(finding);
    const severities = report.findings.map((f) => f.scannerSeverity);
    expect(severities).toEqual(
      [...severities].sort(
        (a, b) =>
          ['critical', 'high', 'medium', 'low', 'info'].indexOf(a) -
          ['critical', 'high', 'medium', 'low', 'info'].indexOf(b),
      ),
    );
    expect(report.scanners.map((s) => [s.tool, s.status, s.version, s.findings])).toEqual([
      ['semgrep', 'ok', '1.184.0', 4],
      ['gitleaks', 'ok', '8.30.1', 1],
      ['osv-scanner', 'ok', '2.7.0', 4],
    ]);
  });

  it('never returns the planted token, anywhere in the report', async () => {
    const report = await scanDirectory({ root: ROOT, runner: fakeRunner(captured()) });
    expect(JSON.stringify(report)).not.toContain(fixtureSecret());
    expect(JSON.stringify({ ...report })).not.toContain(fixtureSecret());
    // ...but hands the value to whoever must redact code windows.
    expect(report.knownSecrets).toEqual([{ ruleId: 'github-pat', value: fixtureSecret() }]);
  });

  it("removes a gitleaks value from another scanner's message", async () => {
    // A value no generic detector recognises, so only the known-secret pass can catch it.
    const value = ['Kq9', 'Zx2Lm4Np6Rt8Vw3Yb5'].join('');
    const outputs = captured();
    outputs.gitleaks = capture('gitleaks.sarif').replaceAll(FIXTURE_SECRET_PLACEHOLDER, value);
    outputs.semgrep = outputs.semgrep.replace(
      'Request input reaches the text of a SQL query.',
      `Request input reaches the text of a SQL query. Value: ${value}.`,
    );
    const report = await scanDirectory({ root: ROOT, runner: fakeRunner(outputs) });
    const sqli = report.findings.find((f) => f.ruleId === 'codewarden.javascript.sql-injection');
    expect(sqli?.message).toContain(`Value: ${secretMarker('github-pat', value)}.`);
    expect(JSON.stringify(report)).not.toContain(value);
  });

  it('keeps only findings in the diff when given one', async () => {
    const diff = parseUnifiedDiff(
      [
        '--- a/src/server.js',
        '+++ b/src/server.js',
        '@@ -19,2 +19,2 @@',
        ' const x = 1;',
        '-db.query(old);',
        '+db.query(sql);',
        '',
      ].join('\n'),
    );
    const report = await scanDirectory({ root: ROOT, runner: fakeRunner(captured()), diff });
    expect(report.findings.map((f) => [f.ruleId, f.inDiff])).toEqual([
      ['codewarden.javascript.sql-injection', true],
    ]);
    expect(report.scanners.map((s) => s.findings)).toEqual([4, 1, 4]);
  });

  it('reports a failed scanner, keeps the others, and marks the scan incomplete', async () => {
    const outputs = { ...captured(), gitleaks: new ScannerRunError('gitleaks', 'timeout') };
    const report = await scanDirectory({ root: ROOT, runner: fakeRunner(outputs) });
    expect(report.complete).toBe(false);
    expect(report.scanners.find((s) => s.tool === 'gitleaks')).toMatchObject({
      status: 'failed',
      error: 'gitleaks timed out and was killed',
      findings: 0,
    });
    expect(report.findings).toHaveLength(8);
  });

  it('treats output in the wrong format as a failed scanner', async () => {
    const report = await scanDirectory({
      root: ROOT,
      runner: fakeRunner({ ...captured(), 'osv-scanner': 'not json' }),
      tools: ['osv-scanner'],
    });
    expect(report.scanners).toMatchObject([
      { status: 'failed', error: 'osv-scanner output is not valid JSON' },
    ]);
  });

  it('lets unexpected errors (bugs) propagate', async () => {
    const runner = fakeRunner({ semgrep: new TypeError('bug') });
    await expect(scanDirectory({ root: ROOT, runner, tools: ['semgrep'] })).rejects.toThrow(
      TypeError,
    );
  });

  it('runs only the requested scanners', async () => {
    const calls: string[] = [];
    const report = await scanDirectory({
      root: ROOT,
      runner: fakeRunner(captured(), calls),
      tools: ['semgrep'],
    });
    expect(calls).toEqual([`semgrep in ${ROOT}`]);
    expect(report.scanners.map((s) => s.tool)).toEqual(['semgrep']);
  });

  it('reports each scanner starting and finishing, and survives a failing listener', async () => {
    const events: ScanProgressEvent[] = [];
    await scanDirectory({
      root: ROOT,
      runner: fakeRunner({ ...captured(), gitleaks: new ScannerRunError('gitleaks', 'timeout') }),
      onProgress: (event) => {
        events.push(event);
        throw new Error('listener bug');
      },
    });
    expect(events.filter((event) => event.phase === 'started').map((event) => event.tool)).toEqual([
      'semgrep',
      'gitleaks',
      'osv-scanner',
    ]);
    expect(events.filter((event) => event.phase === 'finished')).toEqual(
      expect.arrayContaining([
        { tool: 'semgrep', phase: 'finished', status: 'ok', findings: 4 },
        { tool: 'gitleaks', phase: 'finished', status: 'failed', findings: 0 },
        { tool: 'osv-scanner', phase: 'finished', status: 'ok', findings: 4 },
      ]),
    );
  });
});

describe('scanDirectory: cancellation', () => {
  it('passes the signal to every run and rejects once all of them have stopped', async () => {
    const controller = new AbortController();
    const stopped: ScannerTool[] = [];
    const seen: (AbortSignal | undefined)[] = [];
    const runner: ScannerRunner = {
      version: (tool, options) => {
        seen.push(options?.signal);
        return Promise.resolve(VERSIONS[tool]);
      },
      run: (command, options) =>
        new Promise((_, reject) => {
          seen.push(options.signal);
          options.signal?.addEventListener('abort', () => {
            // A runner settles after stopping its scanner; the last one takes a while.
            setTimeout(
              () => {
                stopped.push(command.tool);
                reject(new ScannerRunError(command.tool, 'cancelled'));
              },
              command.tool === 'osv-scanner' ? 30 : 0,
            );
          });
          if (stopped.length === 0 && seen.length === 6) controller.abort();
        }),
    };
    await expect(
      scanDirectory({ root: ROOT, runner, signal: controller.signal }),
    ).rejects.toBeInstanceOf(ScanCancelledError);
    expect(seen).toHaveLength(6);
    expect(seen.every((signal) => signal === controller.signal)).toBe(true);
    expect(stopped.sort()).toEqual(['gitleaks', 'osv-scanner', 'semgrep']);
  });

  it('starts nothing when the signal is already aborted', async () => {
    const calls: string[] = [];
    await expect(
      scanDirectory({
        root: ROOT,
        runner: fakeRunner(captured(), calls),
        signal: AbortSignal.abort(),
      }),
    ).rejects.toBeInstanceOf(ScanCancelledError);
    expect(calls).toEqual([]);
  });

  it('does not start a scanner whose version lookup ends after the abort', async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const runner = fakeRunner(captured(), calls);
    await expect(
      scanDirectory({
        root: ROOT,
        signal: controller.signal,
        runner: {
          ...runner,
          version: (tool) => {
            controller.abort();
            return Promise.resolve(VERSIONS[tool]);
          },
        },
      }),
    ).rejects.toBeInstanceOf(ScanCancelledError);
    expect(calls).toEqual([]);
  });
});
