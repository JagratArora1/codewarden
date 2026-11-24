// `npm run fixtures:capture`: run the three scanners on the fixture app and save their real
// output under src/fixtures/scanner-output/ for the adapter tests (PLAN task 1.3).
//
// Scanner binaries come from CODEWARDEN_SEMGREP_BIN, CODEWARDEN_GITLEAKS_BIN and
// CODEWARDEN_OSV_SCANNER_BIN (default: the names on PATH). OSV-Scanner queries the public OSV
// database, so this needs the network and its results depend on the day it runs.
//
// Before anything is written, the planted token is replaced by FIXTURE_SECRET_PLACEHOLDER and
// the machine's absolute scan root by a neutral one, and the script refuses to write a file in
// which either survives.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FIXTURE_APP_DIR,
  fixtureSecret,
  plantFixtureSecret,
  withoutFixtureSecret,
} from './fixture-secret.js';

const OUTPUT_DIR = fileURLToPath(new URL('../fixtures/scanner-output/', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const RULES = fileURLToPath(new URL('../../rules/semgrep/javascript.yml', import.meta.url));
const NEUTRAL_ROOT = process.platform === 'win32' ? 'C:/scan-root' : '/scan-root';

const semgrep = process.env.CODEWARDEN_SEMGREP_BIN ?? 'semgrep';
const gitleaks = process.env.CODEWARDEN_GITLEAKS_BIN ?? 'gitleaks';
const osvScanner = process.env.CODEWARDEN_OSV_SCANNER_BIN ?? 'osv-scanner';

interface Capture {
  readonly file: string;
  readonly bin: string;
  readonly tool: string;
  readonly args: readonly string[];
  /** Exit codes that mean "ran fine" (OSV-Scanner exits 1 when it finds vulnerabilities). */
  readonly okExitCodes: readonly number[];
}

const repoRelative = (path: string): string => relative(REPO_ROOT, path).replaceAll('\\', '/');

const CAPTURES: readonly Capture[] = [
  {
    file: 'semgrep.sarif',
    bin: semgrep,
    tool: 'semgrep',
    args: [
      'scan',
      '--config',
      RULES,
      '--no-rewrite-rule-ids',
      '--disable-nosem',
      '--metrics=off',
      '--disable-version-check',
      '--sarif',
      '.',
    ],
    okExitCodes: [0],
  },
  {
    file: 'gitleaks.sarif',
    bin: gitleaks,
    tool: 'gitleaks',
    args: [
      'dir',
      '.',
      '--report-format',
      'sarif',
      '--report-path',
      '-',
      '--no-banner',
      '--exit-code',
      '0',
    ],
    okExitCodes: [0],
  },
  {
    file: 'gitleaks-redacted.sarif',
    bin: gitleaks,
    tool: 'gitleaks',
    args: [
      'dir',
      '.',
      '--report-format',
      'sarif',
      '--report-path',
      '-',
      '--no-banner',
      '--exit-code',
      '0',
      '--redact',
    ],
    okExitCodes: [0],
  },
  {
    file: 'osv-scanner.sarif',
    bin: osvScanner,
    tool: 'osv-scanner',
    args: ['scan', 'source', '-r', '--format', 'sarif', '.'],
    okExitCodes: [0, 1],
  },
  {
    file: 'osv-scanner.json',
    bin: osvScanner,
    tool: 'osv-scanner',
    args: ['scan', 'source', '-r', '--format', 'json', '.'],
    okExitCodes: [0, 1],
  },
];

const VERSION_ARGS: Readonly<Record<string, readonly string[]>> = {
  semgrep: ['--version'],
  gitleaks: ['version'],
  'osv-scanner': ['--version'],
};

const childEnv = {
  ...process.env,
  SEMGREP_SEND_METRICS: 'off',
  SEMGREP_ENABLE_VERSION_CHECK: '0',
  PYTHONUTF8: '1',
};

function run(bin: string, args: readonly string[], okExitCodes: readonly number[]): string {
  const result = spawnSync(bin, args, {
    cwd: FIXTURE_APP_DIR,
    env: childEnv,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
  });
  if (result.error) throw result.error;
  if (result.status === null || !okExitCodes.includes(result.status)) {
    throw new Error(`${bin} exited with ${String(result.status)}:\n${result.stderr}`);
  }
  return result.stdout;
}

/** Every spelling of an absolute directory that tools might print (JSON-escaped included). */
function spellings(dir: string): string[] {
  const native = dir.replace(/[\\/]$/u, '');
  const forward = native.replaceAll('\\', '/');
  return [...new Set([native.replaceAll('\\', '\\\\'), native, forward])];
}

function sanitise(text: string, file: string): string {
  // Windows tools may end lines with CRLF; the repo stores LF (.gitattributes). Dropping every
  // carriage return only touches JSON whitespace: JSON strings can't hold a raw CR.
  let clean = withoutFixtureSecret(text).replaceAll(String.fromCharCode(13), '');
  for (const spelling of spellings(FIXTURE_APP_DIR))
    clean = clean.replaceAll(spelling, NEUTRAL_ROOT);
  if (clean.includes(fixtureSecret())) throw new Error(`${file}: the planted token survived`);
  const leftovers = spellings(REPO_ROOT).filter((spelling) => clean.includes(spelling));
  if (leftovers.length > 0) throw new Error(`${file}: an absolute path of this machine survived`);
  return clean;
}

plantFixtureSecret();
mkdirSync(OUTPUT_DIR, { recursive: true });

const versions = Object.fromEntries(
  Object.entries(VERSION_ARGS).map(([tool, args]) => {
    const bin = CAPTURES.find((capture) => capture.tool === tool)?.bin ?? tool;
    return [tool, run(bin, args, [0]).trim()];
  }),
);

for (const capture of CAPTURES) {
  const output = sanitise(run(capture.bin, capture.args, capture.okExitCodes), capture.file);
  writeFileSync(join(OUTPUT_DIR, capture.file), output, 'utf8');
  process.stdout.write(`wrote ${capture.file} (${String(output.length)} characters)\n`);
}

const manifest = {
  capturedAt: new Date().toISOString().slice(0, 10),
  platform: `${process.platform}-${process.arch}`,
  scanRoot: NEUTRAL_ROOT,
  versions,
  captures: CAPTURES.map((capture) => ({
    file: capture.file,
    tool: capture.tool,
    cwd: repoRelative(FIXTURE_APP_DIR),
    args: capture.args.map((arg) => (arg === RULES ? repoRelative(RULES) : arg)),
  })),
};
writeFileSync(join(OUTPUT_DIR, 'capture.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
process.stdout.write('wrote capture.json\n');
