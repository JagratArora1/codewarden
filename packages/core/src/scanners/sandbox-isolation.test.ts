import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDockerRunner,
  DEFAULT_SANDBOX_LIMITS,
  sandboxCreateArgs,
  SANDBOX_SCAN_ROOT,
  ScannerRunError,
  type DockerRunnerOptions,
  type ScannerBinary,
  type ScannerRunResult,
} from '../index.js';

// Integration tests for the Docker sandbox (task 6.3). Opt-in: they need a Docker daemon and the
// scanner image, named by CODEWARDEN_SANDBOX_IMAGE (CI builds it; locally
// `npm run sandbox:build` then `CODEWARDEN_SANDBOX_IMAGE=codewarden-scanners:local npm run
// test:sandbox`). Each probe is a small program run through the real runner, under exactly the
// flags a scanner gets, in place of the scanner.
const image = process.env.CODEWARDEN_SANDBOX_IMAGE ?? '';
const ALL_EXIT_CODES = Array.from({ length: 256 }, (_, code) => code);
const docker = (...args: string[]): string =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000 }).trim();

describe.skipIf(image === '')('Docker sandbox isolation (opt-in: CODEWARDEN_SANDBOX_IMAGE)', () => {
  const prefix = `cwtest-${randomBytes(4).toString('hex')}`;
  let checkout: string;
  let osvDb: string;

  beforeAll(() => {
    checkout = mkdtempSync(join(tmpdir(), 'codewarden-sandbox-src-'));
    writeFileSync(join(checkout, 'app.js'), 'console.log("hello");\n');
    osvDb = mkdtempSync(join(tmpdir(), 'codewarden-sandbox-osv-'));
  });
  afterAll(() => {
    rmSync(checkout, { recursive: true, force: true });
    rmSync(osvDb, { recursive: true, force: true });
  });

  const leftovers = (): string => docker('ps', '--all', '--quiet', '--filter', `name=^/${prefix}-`);

  /**
   * Run `program` in the sandbox in place of a scanner and return whatever it printed. As
   * `osv-scanner`, the run also gets the read-only OSV database mount.
   */
  function probe(
    program: ScannerBinary,
    options: Partial<DockerRunnerOptions> & { readonly tool?: 'semgrep' | 'osv-scanner' } = {},
  ): Promise<ScannerRunResult> {
    const tool = options.tool ?? 'semgrep';
    const runner = createDockerRunner({
      image,
      sourceDir: checkout,
      osvDatabaseDir: osvDb,
      namePrefix: prefix,
      timeoutMs: 60_000,
      ...options,
      executables: { [tool]: program },
    });
    return runner.run(
      {
        tool,
        args: tool === 'osv-scanner' ? ['scan', 'source'] : [],
        env: {},
        okExitCodes: ALL_EXIT_CODES,
      },
      { cwd: SANDBOX_SCAN_ROOT },
    );
  }
  const sh = (script: string): ScannerBinary => ({ command: 'sh', prefixArgs: ['-c', script] });
  const python = (script: string): ScannerBinary => ({
    command: 'python3',
    prefixArgs: ['-c', script],
  });

  it('has no network: only loopback, no route out, no DNS', { timeout: 120_000 }, async () => {
    const result = await probe(
      python(`
import json, os, socket
report = {"interfaces": sorted(os.listdir("/sys/class/net"))}
try:
    socket.create_connection(("1.1.1.1", 443), timeout=5)
    report["tcp"] = "connected"
except OSError as error:
    report["tcp"] = error.errno
try:
    socket.getaddrinfo("api.osv.dev", 443)
    report["dns"] = "resolved"
except OSError as error:
    report["dns"] = type(error).__name__
print(json.dumps(report))
`),
    );
    const report = JSON.parse(result.stdout) as {
      interfaces: string[];
      tcp: unknown;
      dns: unknown;
    };
    expect(report.interfaces).toEqual(['lo']);
    expect(report.tcp).toBe(101); // ENETUNREACH
    expect(report.dns).not.toBe('resolved');

    // The image's own curl can't reach the OSV API either (6: can't resolve, 7: can't connect).
    const curl = await probe({
      command: 'curl',
      prefixArgs: ['-sS', '--max-time', '10', 'https://api.osv.dev/v1/query'],
    });
    expect([6, 7]).toContain(curl.exitCode);
  });

  it(
    'cannot write anywhere but /tmp, and cannot execute from /tmp',
    { timeout: 120_000 },
    async () => {
      const script = `
for target in /src/pwned /src/app.js /pwned /etc/pwned /usr/local/bin/semgrep /opt/codewarden/rules/pwned /osv-db/pwned /home/pwned; do
  if ( : > "$target" ) 2>/dev/null; then echo "WROTE $target"; else echo "DENIED $target"; fi
done
if ( : > /tmp/ok ) 2>/dev/null; then echo "WROTE /tmp/ok"; fi
cp /bin/busybox /tmp/busybox && chmod +x /tmp/busybox
if /tmp/busybox true 2>/dev/null; then echo "EXEC /tmp"; else echo "NOEXEC /tmp"; fi
`;
      const result = await probe(sh(script), { tool: 'osv-scanner' });
      const lines = result.stdout.trim().split('\n');
      expect(lines.filter((line) => line.startsWith('WROTE'))).toEqual(['WROTE /tmp/ok']);
      expect(lines).toContain('DENIED /src/pwned');
      expect(lines).toContain('DENIED /src/app.js');
      expect(lines).toContain('DENIED /osv-db/pwned');
      expect(lines).toContain('DENIED /usr/local/bin/semgrep');
      expect(lines).toContain('NOEXEC /tmp');
      // Nothing reached the host.
      expect(readdirSync(checkout)).toEqual(['app.js']);
      expect(readdirSync(osvDb)).toEqual([]);
    },
  );

  it(
    'runs as nobody with no capabilities, no privilege gain and seccomp',
    { timeout: 120_000 },
    async () => {
      const result = await probe(
        sh('id -u; id -g; grep -E "^(CapEff|CapPrm|CapBnd|NoNewPrivs|Seccomp):" /proc/self/status'),
      );
      const [uid, gid, ...status] = result.stdout.trim().split('\n');
      expect(uid).toBe('65534');
      expect(gid).toBe('65534');
      const field = (name: string): string | undefined =>
        status.find((line) => line.startsWith(`${name}:`))?.split(/\s+/u)[1];
      expect(field('CapEff')).toBe('0000000000000000');
      expect(field('CapPrm')).toBe('0000000000000000');
      expect(field('CapBnd')).toBe('0000000000000000');
      expect(field('NoNewPrivs')).toBe('1');
      expect(field('Seccomp')).toBe('2');
    },
  );

  it('applies the memory, CPU and PID limits', { timeout: 120_000 }, async () => {
    const result = await probe(
      sh(
        'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/cpu.max /sys/fs/cgroup/pids.max',
      ),
    );
    expect(result.stdout.trim().split('\n')).toEqual([
      String(1024 * 1024 * 1024),
      '0',
      '100000 100000',
      String(DEFAULT_SANDBOX_LIMITS.pids),
    ]);
  });

  it('kills a scanner that exceeds the memory limit', { timeout: 120_000 }, async () => {
    const hog = python('s = "x" * (512 * 1024 * 1024); print(len(s))');
    const result = await probe(hog, { limits: { memory: '128m' } });
    expect(result.exitCode).toBe(137);
    expect(result.stdout).toBe('');

    // The same container, kept after exit, says why: the kernel's OOM killer.
    const name = `${prefix}-oom`;
    const args = sandboxCreateArgs({
      image,
      name,
      command: [hog.command, ...(hog.prefixArgs ?? [])],
      workdir: SANDBOX_SCAN_ROOT,
      env: {},
      limits: { ...DEFAULT_SANDBOX_LIMITS, memory: '128m' },
      mounts: [{ source: checkout, target: SANDBOX_SCAN_ROOT }],
      autoRemove: false,
    });
    try {
      docker(...args);
      const started = spawnSync('docker', ['start', '--attach', name], { timeout: 60_000 });
      expect(started.status).toBe(137);
      // Docker records OOMKilled from a separate OOM event, which on cgroup v2 can land just
      // after the exit, so a single read right away is racy (CI failed once that way).
      let oomKilled = '';
      for (let attempt = 0; attempt < 40 && oomKilled !== 'true'; attempt += 1) {
        if (attempt > 0) await new Promise((done) => setTimeout(done, 250));
        oomKilled = docker('inspect', '--format', '{{.State.OOMKilled}}', name);
      }
      expect(oomKilled).toBe('true');
    } finally {
      spawnSync('docker', ['rm', '--force', name]);
    }
  });

  it('stops a fork bomb at the PID limit', { timeout: 120_000 }, async () => {
    const result = await probe(
      python(`
import os, time
children = 0
try:
    while children < 1000:
        if os.fork() == 0:
            time.sleep(10)
            os._exit(0)
        children += 1
except OSError as error:
    print(children, error.errno)
`),
      { limits: { pids: 32 } },
    );
    const [children, errno] = result.stdout.trim().split(' ').map(Number);
    expect(children).toBeLessThan(32);
    expect(errno).toBe(11); // EAGAIN
  });

  it('kills and removes a scanner that runs past the timeout', { timeout: 120_000 }, async () => {
    const started = Date.now();
    const error = await probe({ command: 'sleep', prefixArgs: ['600'] }, { timeoutMs: 5_000 }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ScannerRunError);
    expect(error).toMatchObject({ reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(60_000);
    expect(leftovers()).toBe('');
  });

  it('kills and removes a scanner whose output passes the cap', { timeout: 120_000 }, async () => {
    const error = await probe({ command: 'yes' }, { maxOutputBytes: 1024 * 1024 }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ reason: 'output-too-large' });
    expect(leftovers()).toBe('');
  });

  it('leaves no containers behind', () => {
    expect(leftovers()).toBe('');
    expect(existsSync(join(checkout, 'pwned'))).toBe(false);
  });
});
