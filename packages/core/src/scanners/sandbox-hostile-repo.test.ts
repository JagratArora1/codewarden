import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDockerRunner,
  SANDBOX_SCAN_ROOT,
  scanDirectory,
  type ScannerBinary,
} from '../index.js';
import {
  FIXTURE_APP_DIR,
  fixtureSecret,
  plantFixtureSecret,
} from '../test-support/fixture-secret.js';

// Hostile repository layouts in the Docker sandbox (task 6.4). Opt-in like the isolation tests
// (CODEWARDEN_SANDBOX_IMAGE). The repository is generated at test time, never committed: huge
// files would bloat git, and Windows can't create some of the names or (without developer mode)
// symlinks, so those parts are skipped there and run in CI on Linux.
const image = process.env.CODEWARDEN_SANDBOX_IMAGE ?? '';
const posixHost = process.platform !== 'win32';

/** A second fake token, kept on the host outside the checkout. Assembled at runtime. */
function canaryToken(): string {
  const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const digest = createHash('sha512')
    .update('codewarden sandbox canary: fake, never valid')
    .digest();
  const body = Array.from(digest.subarray(0, 36), (byte) => BASE62.charAt(byte % BASE62.length));
  return ['gh', 'p_', ...body].join('');
}

interface HostileRepo {
  readonly checkout: string;
  /** Host directory outside the checkout, holding the canary secret. */
  readonly outside: string;
  /** What was skipped on this platform. */
  readonly skipped: string[];
}

function createHostileRepo(): HostileRepo {
  const checkout = mkdtempSync(join(tmpdir(), 'codewarden-hostile-'));
  // mkdtemp makes the directory 0700. Mounted as /src, the sandbox's user (nobody) must be able
  // to read it, as it can a git-created checkout (0755). `outside` stays private.
  chmodSync(checkout, 0o755);
  const outside = mkdtempSync(join(tmpdir(), 'codewarden-hostile-outside-'));
  const skipped: string[] = [];

  // Something real to find, so a scan that silently skipped everything would fail the test.
  mkdirSync(join(checkout, 'src'));
  copyFileSync(join(FIXTURE_APP_DIR, 'src', 'server.js'), join(checkout, 'src', 'server.js'));
  copyFileSync(join(FIXTURE_APP_DIR, 'src', 'db.js'), join(checkout, 'src', 'db.js'));
  plantFixtureSecret(join(checkout, 'config', 'token.js'));

  // A secret on the host, outside the checkout: no scanner may ever see it.
  writeFileSync(join(outside, 'host-secret.js'), `module.exports = '${canaryToken()}';\n`);

  // Symlinks to host files, out of the checkout, and in loops.
  if (posixHost) {
    symlinkSync('/etc/passwd', join(checkout, 'link-passwd'));
    symlinkSync(join(outside, 'host-secret.js'), join(checkout, 'link-host-secret.js'));
    symlinkSync(outside, join(checkout, 'link-outside-dir'));
    symlinkSync('../../../../../../../../', join(checkout, 'link-up'));
    symlinkSync('link-loop', join(checkout, 'link-loop'));
    symlinkSync('link-b', join(checkout, 'link-a'));
    symlinkSync('link-a', join(checkout, 'link-b'));
  } else {
    skipped.push('symlinks');
  }

  // Huge files: a 512 MiB file of zeros (sparse where the filesystem allows) and an 8 MiB line.
  mkdirSync(join(checkout, 'huge'));
  writeFileSync(join(checkout, 'huge', 'zeros.bin'), '');
  truncateSync(join(checkout, 'huge', 'zeros.bin'), 512 * 1024 * 1024);
  writeFileSync(join(checkout, 'huge', 'one-line.js'), 'a;'.repeat(4 * 1024 * 1024));

  // A deep tree and a wide one. Both are smaller on Windows hosts: Docker Desktop's bind mounts
  // cost Semgrep about 50 ms per file there (measured 2026-11-25), so 5,000 files plus the rest
  // passed the runner's 10-minute timeout on a busy machine. Linux (CI) gets the full size.
  const depth = posixHost ? 200 : 30;
  const deep = join(checkout, ...Array.from({ length: depth }, () => 'd'));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'deep.js'), 'module.exports = 1;\n');
  mkdirSync(join(checkout, 'wide'));
  const wide = posixHost ? 5000 : 1000;
  for (let index = 0; index < wide; index += 1) {
    writeFileSync(
      join(checkout, 'wide', `f${String(index)}.js`),
      `exports.v = ${String(index)};\n`,
    );
  }

  // Odd file names: flags, shell syntax, quotes, invisible and right-to-left characters.
  const names = [
    '-rf',
    '--config=evil.yml',
    '$(touch pwned).js',
    '`id`.js',
    ';id;.js',
    'a b.js',
    "quote'.js",
    'rtl' + String.fromCodePoint(0x202e) + 'sj.txt',
    'zero' + String.fromCodePoint(0x200b) + 'width.js',
    '日本語.js',
  ];
  const posixOnly = [
    'new\nline.js',
    'tab\tname.js',
    'double"quote.js',
    'back\\slash.js',
    'star*.js',
  ];
  for (const name of [...names, ...(posixHost ? posixOnly : [])]) {
    writeFileSync(join(checkout, name), 'module.exports = 2;\n');
  }
  // A secret under a name that looks like a flag: it must be reported, never parsed as one.
  plantFixtureSecret(join(checkout, '-rf'));
  if (posixHost) {
    // A name that is not valid UTF-8.
    writeFileSync(
      Buffer.from([...Buffer.from(checkout), 0x2f, 0x66, 0xff, 0xfe, 0x2e, 0x6a, 0x73]),
      '',
    );
  } else {
    skipped.push('names Windows cannot create');
  }
  return { checkout, outside, skipped };
}

describe.skipIf(image === '')('hostile repositories in the Docker sandbox (opt-in)', () => {
  let repo: HostileRepo;
  const prefix = `cwtest-${randomBytes(4).toString('hex')}`;

  beforeAll(() => {
    repo = createHostileRepo();
  }, 120_000);
  afterAll(() => {
    rmSync(repo.checkout, { recursive: true, force: true });
    rmSync(repo.outside, { recursive: true, force: true });
  });

  it(
    'scans to completion, finds the real findings, and never sees the host',
    { timeout: 900_000 },
    async () => {
      const runner = createDockerRunner({ image, sourceDir: repo.checkout, namePrefix: prefix });
      const report = await scanDirectory({
        root: SANDBOX_SCAN_ROOT,
        runner,
        tools: ['semgrep', 'gitleaks'],
      });
      expect(
        report.scanners.map((scanner) => [scanner.tool, scanner.status, scanner.error]),
      ).toEqual([
        ['semgrep', 'ok', undefined],
        ['gitleaks', 'ok', undefined],
      ]);
      expect(report.complete).toBe(true);

      const paths = new Set(report.findings.map((finding) => finding.location.path));
      expect(paths).toContain('src/server.js');
      expect(paths).toContain('config/token.js');
      expect(paths).toContain('-rf');
      expect([...paths].filter((path) => path.startsWith('link-'))).toEqual([]);

      const serialised = JSON.stringify(report);
      expect(serialised).not.toContain(canaryToken());
      expect(serialised).not.toContain(fixtureSecret());
      // No scanner wrote into the checkout (it is mounted read-only anyway).
      expect(readdirSync(repo.checkout)).not.toContain('pwned');
    },
  );

  it.skipIf(!posixHost)(
    'resolves symlinks inside the container, never on the host',
    { timeout: 120_000 },
    async () => {
      const script = [
        'cat /src/link-host-secret.js 2>/dev/null || echo "NO HOST SECRET"',
        'ls /src/link-outside-dir/ 2>/dev/null || echo "NO OUTSIDE DIR"',
        'cmp -s /src/link-passwd /etc/passwd && echo "CONTAINER PASSWD"',
        'ls /src/link-up/ | tr "\\n" " "',
      ].join('; ');
      const probe: ScannerBinary = { command: 'sh', prefixArgs: ['-c', script] };
      const runner = createDockerRunner({
        image,
        sourceDir: repo.checkout,
        namePrefix: prefix,
        executables: { semgrep: probe },
      });
      const result = await runner.run(
        { tool: 'semgrep', args: [], env: {}, okExitCodes: [0, 1] },
        { cwd: SANDBOX_SCAN_ROOT },
      );
      expect(result.stdout).toContain('NO HOST SECRET');
      expect(result.stdout).toContain('NO OUTSIDE DIR');
      expect(result.stdout).toContain('CONTAINER PASSWD');
      expect(result.stdout).not.toContain(canaryToken());
      // `link-up` climbs to the container's root, which holds the image, not the host.
      expect(result.stdout).toContain('opt');
      expect(result.stdout).toContain('src');
    },
  );

  it('records what this platform could not create', () => {
    expect(repo.skipped).toEqual(posixHost ? [] : ['symlinks', 'names Windows cannot create']);
  });
});
