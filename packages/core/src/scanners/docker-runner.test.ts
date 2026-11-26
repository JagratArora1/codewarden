import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDockerRunner,
  DEFAULT_SANDBOX_LIMITS,
  gitleaksCommand,
  GITLEAKS_CONFIG_FILE,
  HOST_RULES_DIR,
  osvScannerCommand,
  OSV_SCANNER_CONFIG_FILE,
  sandboxCommand,
  sandboxCreateArgs,
  SANDBOX_SCAN_ROOT,
  ScannerConfigError,
  ScannerRunError,
  semgrepCommand,
  SEMGREP_RULES_DIR,
  toSandboxPath,
  type DockerRunnerOptions,
  type SandboxSpec,
  type ScannerCommand,
} from '../index.js';

const FAKE_DOCKER = fileURLToPath(
  new URL('../fixtures/fake-docker/fake-docker.mjs', import.meta.url),
);
const SOURCE = fileURLToPath(new URL('../fixtures/vulnerable-app/', import.meta.url));
const IMAGE = 'fake-image:test';

const spec = (overrides: Partial<SandboxSpec> = {}): SandboxSpec => ({
  image: 'codewarden-scanners:local',
  name: 'codewarden-semgrep-1',
  command: ['semgrep', '--version'],
  workdir: '/src',
  env: {},
  limits: DEFAULT_SANDBOX_LIMITS,
  mounts: [{ source: '/var/lib/codewarden/checkouts/42', target: '/src' }],
  autoRemove: true,
  ...overrides,
});

/** The value after `flag` (the first occurrence). */
const valueOf = (args: readonly string[], flag: string): string | undefined =>
  args[args.indexOf(flag) + 1];

describe('sandboxCreateArgs: the hardening flags (ARCHITECTURE §8.2)', () => {
  const args = sandboxCreateArgs(spec());

  it('builds the exact docker create command', () => {
    expect(args).toEqual([
      'create',
      '--name',
      'codewarden-semgrep-1',
      '--label',
      'codewarden.sandbox=1',
      '--rm',
      '--pull',
      'never',
      '--init',
      '--network',
      'none',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,nodev,size=256m',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      '65534:65534',
      '--memory',
      '1g',
      '--memory-swap',
      '1g',
      '--pids-limit',
      '256',
      '--cpus',
      '1',
      '--log-driver',
      'none',
      '--mount',
      'type=bind,source=/var/lib/codewarden/checkouts/42,target=/src,readonly',
      '--workdir',
      '/src',
      'codewarden-scanners:local',
      'semgrep',
      '--version',
    ]);
  });

  it('has no network, a read-only root, no capabilities and no privilege gain', () => {
    expect(valueOf(args, '--network')).toBe('none');
    expect(args).toContain('--read-only');
    expect(valueOf(args, '--cap-drop')).toBe('ALL');
    expect(valueOf(args, '--security-opt')).toBe('no-new-privileges');
    expect(args).not.toContain('--privileged');
    expect(args).not.toContain('--cap-add');
  });

  it('runs as nobody, never root', () => {
    expect(valueOf(args, '--user')).toBe('65534:65534');
  });

  it('gives /tmp as the only writable place, noexec and size-capped', () => {
    expect(valueOf(args, '--tmpfs')).toBe('/tmp:rw,noexec,nosuid,nodev,size=256m');
  });

  it('mounts every source read-only', () => {
    const mounts = sandboxCreateArgs(
      spec({
        mounts: [
          { source: '/checkout', target: '/src' },
          { source: '/var/lib/osv', target: '/osv-db' },
        ],
      }),
    ).filter((_, index, all) => all[index - 1] === '--mount');
    expect(mounts).toEqual([
      'type=bind,source=/checkout,target=/src,readonly',
      'type=bind,source=/var/lib/osv,target=/osv-db,readonly',
    ]);
  });

  it('sets memory without swap, CPU and PID limits', () => {
    const custom = sandboxCreateArgs(
      spec({ limits: { memory: '512m', cpus: 0.5, pids: 64, tmpSize: '64m' } }),
    );
    expect(valueOf(custom, '--memory')).toBe('512m');
    expect(valueOf(custom, '--memory-swap')).toBe('512m');
    expect(valueOf(custom, '--cpus')).toBe('0.5');
    expect(valueOf(custom, '--pids-limit')).toBe('64');
    expect(valueOf(custom, '--tmpfs')).toBe('/tmp:rw,noexec,nosuid,nodev,size=64m');
  });

  it('passes environment variables as single arguments, and only the given ones', () => {
    const withEnv = sandboxCreateArgs(spec({ env: { SEMGREP_SEND_METRICS: 'off', A: 'x y;z' } }));
    expect(withEnv.filter((_, index, all) => all[index - 1] === '--env')).toEqual([
      'SEMGREP_SEND_METRICS=off',
      'A=x y;z',
    ]);
  });

  it('omits --rm only when asked to', () => {
    expect(sandboxCreateArgs(spec({ autoRemove: false }))).not.toContain('--rm');
  });

  it('keeps the command after the image, literally', () => {
    const hostile = ['semgrep', '; rm -rf /', '$(id)', '--privileged', '-v=/:/host'];
    const withHostile = sandboxCreateArgs(spec({ command: hostile }));
    const image = withHostile.indexOf('codewarden-scanners:local');
    expect(withHostile.slice(image + 1)).toEqual(hostile);
    expect(withHostile.slice(0, image)).not.toContain('--privileged');
  });

  it.each([
    ['an image that looks like a flag', { image: '--privileged' }],
    ['an image with spaces', { image: 'evil image' }],
    ['an uppercase image', { image: 'Codewarden:local' }],
    ['a command that starts with a flag', { command: ['--privileged'] }],
    ['an empty command', { command: [] }],
    ['a relative working directory', { workdir: 'src' }],
    ['a working directory with ..', { workdir: '/src/../etc' }],
    [
      'a comma in a mount source',
      { mounts: [{ source: '/tmp/a,readonly=false', target: '/src' }] },
    ],
    ['a quote in a mount source', { mounts: [{ source: '/tmp/"a', target: '/src' }] }],
    ['a newline in a mount source', { mounts: [{ source: '/tmp/a\nb', target: '/src' }] }],
    ['a relative mount source', { mounts: [{ source: 'checkout', target: '/src' }] }],
    ['a mount over /', { mounts: [{ source: '/checkout', target: '/' }] }],
    ['a mount over /tmp', { mounts: [{ source: '/checkout', target: '/tmp' }] }],
    ['a relative mount target', { mounts: [{ source: '/checkout', target: 'src' }] }],
    ['an environment name with =', { env: { 'A=B': 'c' } }],
    ['a memory limit without a unit', { limits: { ...DEFAULT_SANDBOX_LIMITS, memory: '1024' } }],
    ['zero CPUs', { limits: { ...DEFAULT_SANDBOX_LIMITS, cpus: 0 } }],
    ['a tiny PID limit', { limits: { ...DEFAULT_SANDBOX_LIMITS, pids: 1 } }],
    ['a name with a slash', { name: 'a/b' }],
  ] as const)('refuses %s', (_label, overrides) => {
    expect(() => sandboxCreateArgs(spec(overrides as Partial<SandboxSpec>))).toThrow(
      ScannerConfigError,
    );
  });

  it('accepts a digest-pinned image and a Windows mount source', () => {
    const digest = `codewarden-scanners@sha256:${'a'.repeat(64)}`;
    const pinned = sandboxCreateArgs(
      spec({ image: digest, mounts: [{ source: 'C:\\checkouts\\42', target: '/src' }] }),
    );
    expect(pinned).toContain(digest);
    expect(pinned).toContain('type=bind,source=C:\\checkouts\\42,target=/src,readonly');
  });
});

describe('sandboxCommand: adapter commands inside the image', () => {
  it('maps the vendored rule paths onto the copies in the image', () => {
    const semgrep = sandboxCommand(semgrepCommand());
    expect(semgrep[0]).toBe('semgrep');
    expect(valueOf(semgrep, '--config')).toBe('/opt/codewarden/rules/semgrep/');
    expect(semgrep.at(-1)).toBe('.');

    const gitleaks = sandboxCommand(gitleaksCommand());
    expect(valueOf(gitleaks, '--config')).toBe('/opt/codewarden/rules/gitleaks/gitleaks.toml');

    const osv = sandboxCommand(osvScannerCommand());
    expect(valueOf(osv, '--config')).toBe('/opt/codewarden/rules/osv-scanner/osv-scanner.toml');
  });

  it('runs OSV-Scanner offline, against the mounted database', () => {
    const osv = sandboxCommand(osvScannerCommand());
    expect(osv.slice(0, 4)).toEqual(['osv-scanner', 'scan', 'source', '--offline']);
    expect(osv.filter((arg) => arg === '--offline')).toHaveLength(1);
    // Already offline: not added twice.
    const already = osvScannerCommand();
    const twice = sandboxCommand({ ...already, args: ['scan', 'source', '--offline', '.'] });
    expect(twice.filter((arg) => arg === '--offline')).toHaveLength(1);
  });

  it('refuses OSV-Scanner commands it cannot make offline', () => {
    const command: ScannerCommand = { ...osvScannerCommand(), args: ['scan', 'image', 'x'] };
    expect(() => sandboxCommand(command)).toThrow(ScannerConfigError);
  });

  it('leaves Semgrep and gitleaks arguments otherwise unchanged', () => {
    const command = semgrepCommand();
    const mapped = sandboxCommand(command);
    expect(mapped.slice(1).filter((arg) => arg !== '/opt/codewarden/rules/semgrep/')).toEqual(
      command.args.filter((arg) => arg !== SEMGREP_RULES_DIR),
    );
  });

  it('maps paths under the rules directory, keeping trailing slashes', () => {
    const mappings = [{ host: '/app/core/rules/', sandbox: '/opt/codewarden/rules' }];
    expect(toSandboxPath('/app/core/rules', mappings)).toBe('/opt/codewarden/rules');
    expect(toSandboxPath('/app/core/rules/', mappings)).toBe('/opt/codewarden/rules/');
    expect(toSandboxPath('/app/core/rules/semgrep/x.yml', mappings)).toBe(
      '/opt/codewarden/rules/semgrep/x.yml',
    );
    expect(toSandboxPath('/app/core/rules/../../secret', mappings)).toBe(
      '/app/core/rules/../../secret',
    );
    expect(toSandboxPath('/app/core/rules-other/x', mappings)).toBe('/app/core/rules-other/x');
    expect(toSandboxPath('.', mappings)).toBe('.');
    expect(toSandboxPath('--sarif', mappings)).toBe('--sarif');
  });

  it('maps Windows host paths case-insensitively, with either separator', () => {
    const mappings = [
      { host: 'C:\\repo\\packages\\core\\rules\\', sandbox: '/opt/codewarden/rules' },
    ];
    expect(toSandboxPath('c:\\Repo\\packages\\core\\rules\\semgrep\\', mappings)).toBe(
      '/opt/codewarden/rules/semgrep/',
    );
    expect(toSandboxPath('C:/repo/packages/core/rules/gitleaks/gitleaks.toml', mappings)).toBe(
      '/opt/codewarden/rules/gitleaks/gitleaks.toml',
    );
    expect(toSandboxPath('D:\\repo\\packages\\core\\rules\\x', mappings)).toBe(
      'D:\\repo\\packages\\core\\rules\\x',
    );
  });

  it('knows where the adapters keep their default configs', () => {
    for (const path of [SEMGREP_RULES_DIR, GITLEAKS_CONFIG_FILE, OSV_SCANNER_CONFIG_FILE]) {
      expect(toSandboxPath(path)).toMatch(/^\/opt\/codewarden\/rules\//u);
    }
    expect(toSandboxPath(HOST_RULES_DIR)).toBe('/opt/codewarden/rules/');
  });
});

// Each run starts two or three Node processes (the fake CLI), slow under a full parallel suite.
describe('createDockerRunner (with a fake Docker CLI)', { timeout: 30_000 }, () => {
  let state: string;
  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), 'codewarden-fake-docker-'));
  });
  afterEach(() => {
    rmSync(state, { recursive: true, force: true });
  });

  const runnerWith = (overrides: Partial<DockerRunnerOptions> = {}) =>
    createDockerRunner({
      image: IMAGE,
      sourceDir: SOURCE,
      osvDatabaseDir: tmpdir(),
      docker: { command: process.execPath, prefixArgs: [FAKE_DOCKER, `--state=${state}`] },
      ...overrides,
    });
  const command = (args: string[], overrides: Partial<ScannerCommand> = {}): ScannerCommand => ({
    tool: 'semgrep',
    args,
    env: {},
    okExitCodes: [0],
    ...overrides,
  });
  interface Echo {
    readonly command: string[];
    readonly createArgs: string[];
    readonly clientEnv: Record<string, string>;
  }
  const echo = (stdout: string): Echo => JSON.parse(stdout) as Echo;
  const removed = (): string[] =>
    existsSync(join(state, 'rm.log'))
      ? readFileSync(join(state, 'rm.log'), 'utf8').trim().split('\n')
      : [];

  async function failure(promise: Promise<unknown>): Promise<ScannerRunError> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof ScannerRunError) return error;
      throw error;
    }
    throw new Error('expected the run to fail');
  }

  it('creates a hardened container with the checkout at /src and runs the scanner in it', async () => {
    const result = await runnerWith().run(
      command(['scan', '.'], { env: { SEMGREP_SEND_METRICS: 'off' } }),
      { cwd: SANDBOX_SCAN_ROOT },
    );
    expect(result).toMatchObject({ tool: 'semgrep', exitCode: 0 });
    const { command: inside, createArgs } = echo(result.stdout);
    expect(inside).toEqual(['semgrep', 'scan', '.']);
    expect(valueOf(createArgs, '--network')).toBe('none');
    expect(valueOf(createArgs, '--workdir')).toBe('/src');
    expect(valueOf(createArgs, '--env')).toBe('SEMGREP_SEND_METRICS=off');
    expect(valueOf(createArgs, '--mount')).toBe(`type=bind,source=${SOURCE},target=/src,readonly`);
    expect(createArgs.filter((arg) => arg === '--mount')).toHaveLength(1);
    expect(valueOf(createArgs, '--name')).toMatch(/^codewarden-semgrep-[0-9a-f-]{36}$/u);
  });

  it('mounts the OSV database only for OSV-Scanner, and runs it offline', async () => {
    const result = await runnerWith().run(
      { ...osvScannerCommand(), args: [...osvScannerCommand().args, '--fake-exit=1'] },
      { cwd: SANDBOX_SCAN_ROOT },
    );
    expect(result.exitCode).toBe(1);
    const { command: inside, createArgs } = echo(result.stdout);
    expect(inside.slice(0, 4)).toEqual(['osv-scanner', 'scan', 'source', '--offline']);
    expect(createArgs).toContain(`type=bind,source=${tmpdir()},target=/osv-db,readonly`);
  });

  it('fails an OSV-Scanner run when no database is configured', async () => {
    const error = await failure(
      runnerWith({ osvDatabaseDir: undefined }).run(osvScannerCommand(), {
        cwd: SANDBOX_SCAN_ROOT,
      }),
    );
    expect(error).toMatchObject({ tool: 'osv-scanner', reason: 'spawn-failed' });
  });

  it('accepts only the exit codes the command allows', async () => {
    const error = await failure(
      runnerWith().run(command(['--fake-mode=stderr', '--fake-exit=3']), {
        cwd: SANDBOX_SCAN_ROOT,
      }),
    );
    expect(error).toMatchObject({ reason: 'exit-code', exitCode: 3 });
    expect(error.stderrTail.endsWith('END')).toBe(true);
    expect(error.message).toBe('semgrep exited with code 3');
  });

  it('treats a 137 (killed, usually out of memory) as a failed run', async () => {
    const error = await failure(
      runnerWith().run(command(['--fake-exit=137']), { cwd: SANDBOX_SCAN_ROOT }),
    );
    expect(error).toMatchObject({ reason: 'exit-code', exitCode: 137 });
  });

  it('runs in a subdirectory of /src, and refuses any cwd outside it', async () => {
    const sub = await runnerWith().run(command([]), { cwd: '/src/packages/app' });
    expect(valueOf(echo(sub.stdout).createArgs, '--workdir')).toBe('/src/packages/app');
    for (const cwd of [SOURCE, '/', '/srcx', '/src/../etc', 'src', '/tmp']) {
      await expect(runnerWith().run(command([]), { cwd })).rejects.toThrow(ScannerConfigError);
    }
  });

  it('removes the container when the run times out', async () => {
    const started = Date.now();
    const error = await failure(
      runnerWith({ timeoutMs: 500 }).run(command(['--fake-mode=sleep']), {
        cwd: SANDBOX_SCAN_ROOT,
      }),
    );
    expect(error.reason).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(removed()).toHaveLength(1);
    expect(removed()[0]).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('removes the container when the run is cancelled, as on a timeout', async () => {
    const controller = new AbortController();
    const run = failure(
      runnerWith().run(command(['--fake-mode=sleep']), {
        cwd: SANDBOX_SCAN_ROOT,
        signal: controller.signal,
      }),
    );
    // Abort once the container has started (the fake Docker CLI marks it).
    const deadline = Date.now() + 10_000;
    while (!readdirSync(state).some((name) => name.endsWith('.started'))) {
      if (Date.now() > deadline) throw new Error('the container never started');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const started = Date.now();
    controller.abort();
    const error = await run;
    expect(error).toMatchObject({ tool: 'semgrep', reason: 'cancelled' });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(removed()).toHaveLength(1);
    expect(removed()[0]).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('creates no container when the signal is already aborted', async () => {
    const signal = AbortSignal.abort();
    const run = await failure(runnerWith().run(command([]), { cwd: SANDBOX_SCAN_ROOT, signal }));
    expect(run.reason).toBe('cancelled');
    const version = await failure(runnerWith().version('gitleaks', { signal }));
    expect(version.reason).toBe('cancelled');
    expect(readdirSync(state)).toEqual([]);
  });

  it('removes the created container when cancelled before it starts', async () => {
    const controller = new AbortController();
    // The Docker CLI is aborted as `create` answers: the container exists but never starts.
    const runner = createDockerRunner({
      image: IMAGE,
      sourceDir: SOURCE,
      docker: { command: process.execPath, prefixArgs: [FAKE_DOCKER, `--state=${state}`] },
      now: () => {
        // The runner reads the clock just after `create`; abort there.
        if (readdirSync(state).some((name) => name.endsWith('.json'))) controller.abort();
        return Date.now();
      },
    });
    const error = await failure(
      runner.run(command(['--fake-mode=sleep']), {
        cwd: SANDBOX_SCAN_ROOT,
        signal: controller.signal,
      }),
    );
    expect(error.reason).toBe('cancelled');
    expect(readdirSync(state).some((name) => name.endsWith('.started'))).toBe(false);
    expect(removed()).toHaveLength(1);
    expect(removed()[0]).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('removes the container when its output passes the byte cap', async () => {
    const error = await failure(
      runnerWith({ maxOutputBytes: 200_000 }).run(command(['--fake-mode=flood']), {
        cwd: SANDBOX_SCAN_ROOT,
      }),
    );
    expect(error.reason).toBe('output-too-large');
    expect(removed()).toHaveLength(1);
  });

  it('reports a container that cannot be created, and cleans up by name', async () => {
    const error = await failure(
      runnerWith().run(command(['--fake-create=fail']), { cwd: SANDBOX_SCAN_ROOT }),
    );
    expect(error.reason).toBe('spawn-failed');
    expect(error.stderrTail).toContain('fake create failure');
    expect(removed()[0]).toMatch(/^codewarden-semgrep-/u);
  });

  it('reports a missing Docker CLI', async () => {
    const error = await failure(
      runnerWith({ docker: { command: 'codewarden-no-such-docker' } }).run(command([]), {
        cwd: SANDBOX_SCAN_ROOT,
      }),
    );
    expect(error.reason).toBe('spawn-failed');
  });

  it('gives the Docker CLI only an allow-listed environment', async () => {
    // Assembled at runtime so secret scanners stay quiet.
    const fakeKey = ['sk', 'ant', 'api03', 'not-a-real-key'].join('-');
    const result = await runnerWith({
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: fakeKey,
        GITHUB_TOKEN: 'not-a-token',
        DATABASE_URL: 'postgres://user:pass@db/codewarden',
        DOCKER_HOST: 'unix:///var/run/docker.sock',
      },
    }).run(command([]), { cwd: SANDBOX_SCAN_ROOT });
    const { clientEnv, createArgs } = echo(result.stdout);
    expect(JSON.stringify(clientEnv)).not.toContain(fakeKey);
    expect(clientEnv).not.toHaveProperty('GITHUB_TOKEN');
    expect(clientEnv).not.toHaveProperty('DATABASE_URL');
    expect(clientEnv.DOCKER_HOST).toBe('unix:///var/run/docker.sock');
    // Nothing from the worker's environment is forwarded into the container.
    expect(createArgs).not.toContain('--env');
  });

  it('reads each version once, in a container without the checkout or the network', async () => {
    const runner = runnerWith({ image: 'fake-image:print-1.184.0' });
    expect(await runner.version('semgrep')).toBe('1.184.0');
    expect(await runner.version('semgrep')).toBe('1.184.0');
    const records = readdirSync(state).filter((file) => file.endsWith('.json'));
    expect(records).toHaveLength(1);
    const { createArgs, command: inside } = JSON.parse(
      readFileSync(join(state, records[0] ?? ''), 'utf8'),
    ) as Echo;
    expect(inside).toEqual(['semgrep', '--version']);
    expect(createArgs).not.toContain('--mount');
    expect(valueOf(createArgs, '--network')).toBe('none');
  });

  it('fails, and asks again next time, when the version command prints no version', async () => {
    const runner = runnerWith({ image: 'fake-image:print-unknown' });
    await expect(runner.version('gitleaks')).rejects.toThrow(ScannerRunError);
    await expect(runner.version('gitleaks')).rejects.toThrow(ScannerRunError);
    expect(readdirSync(state).filter((file) => file.endsWith('.json'))).toHaveLength(2);
  });

  it('measures the duration with the injected clock', async () => {
    let tick = 1000;
    const result = await runnerWith({ now: () => (tick += 250) }).run(command([]), {
      cwd: SANDBOX_SCAN_ROOT,
    });
    expect(result.durationMs).toBe(750);
  });

  it('refuses unusable options when it is created', () => {
    expect(() => runnerWith({ sourceDir: 'relative/checkout' })).toThrow(ScannerConfigError);
    expect(() => runnerWith({ sourceDir: '/tmp/a,b' })).toThrow(ScannerConfigError);
    expect(() => runnerWith({ image: '--privileged' })).toThrow(ScannerConfigError);
    expect(() => runnerWith({ limits: { memory: 'lots' } })).toThrow(ScannerConfigError);
    expect(() => runnerWith({ osvDatabaseDir: 'osv' })).toThrow(ScannerConfigError);
  });
});
