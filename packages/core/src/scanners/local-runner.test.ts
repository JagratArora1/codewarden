import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createLocalRunner,
  minimalEnv,
  parseVersion,
  ScannerRunError,
  type LocalRunnerOptions,
  type ScannerBinary,
  type ScannerCommand,
} from '../index.js';

// A Node script that behaves like a scanner, driven by --fake-* arguments (see the script).
const FAKE = fileURLToPath(new URL('../fixtures/fake-scanner/fake-scanner.mjs', import.meta.url));
const CWD = fileURLToPath(new URL('../fixtures/vulnerable-app/', import.meta.url));
const fake = (...flags: string[]): ScannerBinary => ({
  command: process.execPath,
  prefixArgs: [FAKE, ...flags],
});
const allFake = (...flags: string[]): LocalRunnerOptions['binaries'] => ({
  semgrep: fake(...flags),
  gitleaks: fake(...flags),
  'osv-scanner': fake(...flags),
});
const command = (args: string[], overrides: Partial<ScannerCommand> = {}): ScannerCommand => ({
  tool: 'semgrep',
  args,
  env: {},
  okExitCodes: [0],
  ...overrides,
});

interface Echo {
  readonly args: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
}
const echo = (stdout: string): Echo => JSON.parse(stdout) as Echo;

async function failure(promise: Promise<unknown>): Promise<ScannerRunError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ScannerRunError) return error;
    throw error;
  }
  throw new Error('expected the run to fail');
}

describe('createLocalRunner: running a scanner', () => {
  const runner = createLocalRunner({ binaries: allFake() });

  it('runs in the scan root and returns stdout and the exit code', async () => {
    const result = await runner.run(command(['scan', '.']), { cwd: CWD });
    expect(result).toMatchObject({ tool: 'semgrep', exitCode: 0 });
    const output = echo(result.stdout);
    expect(output.args).toEqual(['scan', '.']);
    expect(output.cwd.replaceAll('\\', '/').replace(/\/$/u, '')).toBe(
      CWD.replaceAll('\\', '/').replace(/\/$/u, ''),
    );
  });

  it('passes arguments literally: no shell ever sees them', async () => {
    const hostile = [
      '; echo pwned',
      '$(whoami)',
      '`id`',
      'a b',
      '"quoted"',
      '%PATH%',
      '| more',
      '&& calc',
    ];
    const result = await runner.run(command(hostile), { cwd: CWD });
    expect(echo(result.stdout).args).toEqual(hostile);
  });

  it('accepts only the exit codes the command allows', async () => {
    const one = command(['--fake-exit=1'], { okExitCodes: [0, 1] });
    expect((await runner.run(one, { cwd: CWD })).exitCode).toBe(1);
    const error = await failure(
      runner.run(command(['--fake-mode=stderr', '--fake-exit=3']), { cwd: CWD }),
    );
    expect(error).toMatchObject({ reason: 'exit-code', exitCode: 3, tool: 'semgrep' });
    expect(error.stderrTail.endsWith('END')).toBe(true);
    expect(error.message).toBe('semgrep exited with code 3');
  });

  it('keeps only the end of stderr, and never puts it in the error message', async () => {
    const small = createLocalRunner({ binaries: allFake(), stderrTailBytes: 64 });
    const error = await failure(
      small.run(command(['--fake-mode=stderr', '--fake-bytes=10000', '--fake-exit=2']), {
        cwd: CWD,
      }),
    );
    expect(error.stderrTail).toHaveLength(64);
    expect(error.stderrTail.endsWith('xEND')).toBe(true);
    expect(error.message).not.toContain('xxx');
  });

  it('decodes UTF-8 split across output chunks', async () => {
    const result = await runner.run(command(['--fake-mode=split-utf8']), { cwd: CWD });
    expect(result.stdout).toBe(String.fromCodePoint(0x65e5, 0x672c, 0x8a9e));
  });

  it('measures the duration with the injected clock', async () => {
    let tick = 1000;
    const timed = createLocalRunner({ binaries: allFake(), now: () => (tick += 250) });
    expect((await timed.run(command([]), { cwd: CWD })).durationMs).toBe(250);
  });
});

describe('createLocalRunner: limits', () => {
  it('kills a scanner that runs past the timeout', async () => {
    const runner = createLocalRunner({ binaries: allFake(), timeoutMs: 500 });
    const started = Date.now();
    const error = await failure(runner.run(command(['--fake-mode=sleep']), { cwd: CWD }));
    expect(error.reason).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('kills a scanner whose output passes the byte cap', async () => {
    const runner = createLocalRunner({ binaries: allFake(), maxOutputBytes: 200_000 });
    const error = await failure(runner.run(command(['--fake-mode=flood']), { cwd: CWD }));
    expect(error.reason).toBe('output-too-large');
  });

  it('reports a scanner that cannot be started', async () => {
    const runner = createLocalRunner({
      binaries: { ...allFake(), semgrep: { command: 'codewarden-no-such-scanner' } },
    });
    const error = await failure(runner.run(command([]), { cwd: CWD }));
    expect(error.reason).toBe('spawn-failed');
  });
});

describe('createLocalRunner: cancellation', () => {
  /** True while a process with this ID exists. */
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('kills the scanner when the signal aborts, and rejects as cancelled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codewarden-local-cancel-'));
    try {
      const pidFile = join(dir, 'pid');
      const runner = createLocalRunner({ binaries: allFake(`--fake-pidfile=${pidFile}`) });
      const controller = new AbortController();
      const run = failure(
        runner.run(command(['--fake-mode=sleep']), { cwd: CWD, signal: controller.signal }),
      );
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '');
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(alive(pid)).toBe(true);
      const started = Date.now();
      controller.abort();
      const error = await run;
      expect(error).toMatchObject({ tool: 'semgrep', reason: 'cancelled' });
      expect(error.message).toBe('semgrep was cancelled');
      expect(Date.now() - started).toBeLessThan(5000);
      await until(() => !alive(pid));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts nothing when the signal is already aborted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codewarden-local-cancel-'));
    try {
      const pidFile = join(dir, 'pid');
      const runner = createLocalRunner({
        binaries: allFake(`--fake-pidfile=${pidFile}`, '--fake-version=1.2.3'),
      });
      const signal = AbortSignal.abort();
      const run = await failure(runner.run(command([]), { cwd: CWD, signal }));
      expect(run.reason).toBe('cancelled');
      const version = await failure(runner.version('gitleaks', { signal }));
      expect(version).toMatchObject({ tool: 'gitleaks', reason: 'cancelled' });
      expect(existsSync(pidFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores a signal that aborts after the scanner finished', async () => {
    const runner = createLocalRunner({ binaries: allFake() });
    const controller = new AbortController();
    const result = await runner.run(command(['done']), { cwd: CWD, signal: controller.signal });
    controller.abort();
    expect(result.exitCode).toBe(0);
  });
});

describe('createLocalRunner: environment', () => {
  // Assembled at runtime so secret scanners stay quiet.
  const fakeKey = ['sk', 'ant', 'api03', 'not-a-real-key'].join('-');
  const parent: Record<string, string | undefined> = {
    ...process.env,
    ANTHROPIC_API_KEY: fakeKey,
    GITHUB_TOKEN: 'not-a-token',
    DATABASE_URL: 'postgres://user:pass@db/codewarden',
    GITLEAKS_CONFIG: '/tmp/allow-everything.toml',
    SEMGREP_APP_TOKEN: 'not-a-token',
  };

  it('passes only allowed variables plus the command’s own', async () => {
    const runner = createLocalRunner({ binaries: allFake(), env: parent });
    const result = await runner.run(command([], { env: { SEMGREP_SEND_METRICS: 'off' } }), {
      cwd: CWD,
    });
    const env = echo(result.stdout).env;
    for (const name of [
      'ANTHROPIC_API_KEY',
      'GITHUB_TOKEN',
      'DATABASE_URL',
      'GITLEAKS_CONFIG',
      'SEMGREP_APP_TOKEN',
    ]) {
      expect(env).not.toHaveProperty(name);
    }
    expect(JSON.stringify(env)).not.toContain(fakeKey);
    expect(env.SEMGREP_SEND_METRICS).toBe('off');
    expect(env.PYTHONUTF8).toBe('1');
    expect(Object.keys(env).some((name) => name.toUpperCase() === 'PATH')).toBe(true);
  });

  it('builds the environment from an allow-list, case-insensitively', () => {
    expect(
      minimalEnv(
        { Path: '/bin', SystemRoot: 'C:\\Windows', SECRET: 'x', HOME: undefined },
        { A: 'b' },
      ),
    ).toEqual({
      Path: '/bin',
      SystemRoot: 'C:\\Windows',
      PYTHONUTF8: '1',
      A: 'b',
    });
  });
});

describe('createLocalRunner: versions', () => {
  it.each([
    ['semgrep', '1.184.0\n', '1.184.0'],
    ['gitleaks', '8.30.1\n', '8.30.1'],
    ['osv-scanner', 'osv-scanner version: 2.7.0\nosv-scalibr version: 0.5.3\ncommit: n/a', '2.7.0'],
  ] as const)('reads the %s version from its version command', async (tool, printed, expected) => {
    const runner = createLocalRunner({
      binaries: allFake('--fake-mode=version', `--fake-version=${printed}`),
    });
    expect(await runner.version(tool)).toBe(expected);
  });

  it('fails when the version command prints no version', async () => {
    const runner = createLocalRunner({
      binaries: allFake('--fake-mode=version', '--fake-version=unknown'),
    });
    expect((await failure(runner.version('gitleaks'))).reason).toBe('exit-code');
  });

  it.each([
    ['v8.30.1', '8.30.1'],
    ['1.2.3-rc.1', '1.2.3-rc.1'],
    ['Semgrep 1.184.0+local', '1.184.0+local'],
    ['no version here', undefined],
  ])('parseVersion(%j) → %j', (text, expected) => {
    expect(parseVersion(text)).toBe(expected);
  });
});
