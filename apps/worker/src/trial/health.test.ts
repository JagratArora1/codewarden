import { describe, expect, it } from 'vitest';
import { ConfigError } from '@codewarden/core';
import type { Migration } from '@codewarden/db';
import {
  allOk,
  checkAppCredentials,
  checkDocker,
  checkOsvDatabase,
  checkPostgres,
  checkReceiver,
  checkTemporal,
  configErrorNames,
  formatCheck,
  migrationStatus,
  OSV_MAX_AGE_MS,
  runTrialChecks,
  TRIAL_CHECKS,
  type TrialProbes,
} from './health.js';

// Test-only values, assembled at runtime so secret scanners (codewarden's own included) stay
// quiet. None of them is real.
const armour = (edge: 'BEGIN' | 'END') => `-----${edge} RSA PRIVATE KEY-----`;
const KEY_BODY = 'TUlJRWZha2VrZXlmb3J0ZXN0cw==';
const FAKE_PEM = `${armour('BEGIN')}\\n${KEY_BODY}\\n${armour('END')}`;
const WEBHOOK_SECRET = ['trial', 'health', 'webhook', 'secret', '0123456789'].join('-');
const DB_PASSWORD = ['not', 'a', 'real', 'password'].join('-');
const DATABASE_URL = `postgres://codewarden:${DB_PASSWORD}@127.0.0.1:5432/codewarden`;
const SMEE_URL = ['https://smee.io', 'trialHealthChannel42'].join('/');

const NOW = Date.parse('2026-11-26T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const GOOD_ENV = {
  DATABASE_URL,
  CODEWARDEN_SANDBOX: 'docker',
  CODEWARDEN_OSV_DB_DIR: '/srv/codewarden/osv-db',
  GITHUB_APP_ID: '123456',
  GITHUB_APP_PRIVATE_KEY: FAKE_PEM,
  GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
  CODEWARDEN_WEBHOOK_PROXY_URL: SMEE_URL,
};

const FILES: Migration[] = [
  { name: '0001_initial.sql', sql: 'SELECT 1;', checksum: 'a1' },
  { name: '0002_more.sql', sql: 'SELECT 2;', checksum: 'b2' },
];

interface Recorded {
  readonly ports: number[];
  readonly urls: string[];
  readonly temporalTargets: [string, string][];
  readonly images: string[];
  readonly dirs: string[];
}

/** Probes for a healthy stack; each test overrides what it needs. */
function fakeProbes(overrides: Partial<TrialProbes> = {}): TrialProbes & Recorded {
  const recorded: Recorded = { ports: [], urls: [], temporalTargets: [], images: [], dirs: [] };
  return {
    ...recorded,
    healthz: (port) => {
      recorded.ports.push(port);
      return Promise.resolve({
        kind: 'answered',
        status: 200,
        body: { status: 'ok', webhooks: 'configured' },
      });
    },
    appliedMigrations: (url) => {
      recorded.urls.push(url);
      return Promise.resolve({
        kind: 'read',
        applied: FILES.map(({ name, checksum }) => ({ name, checksum })),
      });
    },
    migrationFiles: () => Promise.resolve(FILES),
    temporal: (address, namespace) => {
      recorded.temporalTargets.push([address, namespace]);
      return Promise.resolve({ kind: 'ok' });
    },
    docker: (image) => {
      recorded.images.push(image);
      return Promise.resolve({ kind: 'up', image: 'present' });
    },
    osvArchives: (dir) => {
      recorded.dirs.push(dir);
      return Promise.resolve({
        kind: 'listed',
        archives: [{ ecosystem: 'npm', modifiedMs: NOW - 2 * DAY }],
      });
    },
    now: () => NOW,
    ...overrides,
  };
}

describe('runTrialChecks', () => {
  it('reports every part of a healthy stack as OK, in a fixed order', async () => {
    const results = await runTrialChecks(GOOD_ENV, fakeProbes());
    expect(results.map((result) => result.check)).toEqual([...TRIAL_CHECKS]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(allOk(results)).toBe(true);
    expect(results.map(formatCheck)).toEqual([
      'OK       receiver         answers on 127.0.0.1:3000, webhooks configured',
      'OK       postgres         reachable, all 2 migrations applied',
      'OK       temporal         answers, and the review namespace exists',
      'OK       docker           daemon up, sandbox image present',
      'OK       osv database     1 archive, the oldest refreshed 2.0 days ago',
      'OK       app credentials  GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET, CODEWARDEN_WEBHOOK_PROXY_URL are set',
    ]);
  });

  it('runs only the checks asked for', async () => {
    const probes = fakeProbes();
    const results = await runTrialChecks(GOOD_ENV, probes, { checks: ['docker', 'postgres'] });
    expect(results.map((result) => result.check)).toEqual(['docker', 'postgres']);
    expect(probes.ports).toEqual([]);
  });

  it('turns a probe that throws into a fixed message without its error text', async () => {
    const probes = fakeProbes({
      docker: () => Promise.reject(new Error(`boom ${DATABASE_URL}`)),
    });
    const [result] = await runTrialChecks(GOOD_ENV, probes, { checks: ['docker'] });
    expect(result).toEqual({
      check: 'docker',
      ok: false,
      message: 'the check failed unexpectedly',
    });
  });

  it('gives up on a check that hangs', async () => {
    const probes = fakeProbes({ temporal: () => new Promise(() => undefined) });
    const [result] = await runTrialChecks(GOOD_ENV, probes, {
      checks: ['temporal'],
      timeoutMs: 20,
    });
    expect(result).toEqual({ check: 'temporal', ok: false, message: 'no result within 1 s' });
  });

  it('never prints a secret or the database URL, whatever goes wrong', async () => {
    const scenarios: { env: Record<string, string>; probes: TrialProbes }[] = [
      { env: GOOD_ENV, probes: fakeProbes() },
      {
        env: { ...GOOD_ENV, GITHUB_WEBHOOK_SECRET: 'short', PORT: 'not-a-port' },
        probes: fakeProbes({
          healthz: () => Promise.resolve({ kind: 'answered', status: 500, body: DATABASE_URL }),
          appliedMigrations: () => Promise.resolve({ kind: 'rejected' }),
          temporal: () => Promise.resolve({ kind: 'unreachable' }),
          docker: () => Promise.resolve({ kind: 'down' }),
          osvArchives: () => Promise.resolve({ kind: 'no-directory' }),
        }),
      },
      {
        env: { ...GOOD_ENV, DATABASE_URL: `mysql://root:${DB_PASSWORD}@db/x` },
        probes: fakeProbes({
          appliedMigrations: () => Promise.reject(new Error(DATABASE_URL)),
        }),
      },
      {
        env: { ...GOOD_ENV, GITHUB_APP_PRIVATE_KEY: KEY_BODY, CODEWARDEN_SANDBOX: 'local' },
        probes: fakeProbes(),
      },
    ];
    for (const { env, probes } of scenarios) {
      const output = (await runTrialChecks(env, probes)).map(formatCheck).join('\n');
      for (const secret of [DB_PASSWORD, DATABASE_URL, WEBHOOK_SECRET, KEY_BODY, SMEE_URL]) {
        expect(output).not.toContain(secret);
      }
      expect(output).not.toContain('smee.io/');
      expect(output).not.toContain('short');
    }
  });
});

describe('checkReceiver', () => {
  it('asks 127.0.0.1 on PORT', async () => {
    const probes = fakeProbes();
    const result = await checkReceiver({ PORT: '3456' }, probes);
    expect(probes.ports).toEqual([3456]);
    expect(result).toEqual({
      check: 'receiver',
      ok: true,
      message: 'answers on 127.0.0.1:3456, webhooks configured',
    });
  });

  it('says how to start the receiver when nothing answers', async () => {
    const result = await checkReceiver(
      {},
      fakeProbes({ healthz: () => Promise.resolve({ kind: 'unreachable' }) }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toBe('nothing answers on 127.0.0.1:3000: start `npm run dev:receiver`');
  });

  it("refuses an answer that isn't codewarden's health response", async () => {
    for (const answer of [
      { status: 404, body: { status: 'ok', webhooks: 'configured' } },
      { status: 200, body: undefined },
      { status: 200, body: { status: 'ok' } },
    ]) {
      const result = await checkReceiver(
        {},
        fakeProbes({ healthz: () => Promise.resolve({ kind: 'answered', ...answer }) }),
      );
      expect(result.ok).toBe(false);
      expect(result.message).toContain('is another program on port 3000?');
    }
  });

  it('flags a receiver running without the App credentials', async () => {
    const result = await checkReceiver(
      {},
      fakeProbes({
        healthz: () =>
          Promise.resolve({
            kind: 'answered',
            status: 200,
            body: { status: 'ok', webhooks: 'not configured' },
          }),
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain('webhooks get 503');
  });

  it('reports an invalid PORT without probing', async () => {
    const probes = fakeProbes();
    const result = await checkReceiver({ PORT: '70000' }, probes);
    expect(result).toEqual({
      check: 'receiver',
      ok: false,
      message: 'PORT in .env is not a port number',
    });
    expect(probes.ports).toEqual([]);
  });
});

describe('checkPostgres', () => {
  it('connects with DATABASE_URL and never repeats it', async () => {
    const probes = fakeProbes();
    const result = await checkPostgres(GOOD_ENV, probes);
    expect(probes.urls).toEqual([DATABASE_URL]);
    expect(result.ok).toBe(true);
  });

  it('needs a postgres:// DATABASE_URL', async () => {
    for (const env of [{}, { DATABASE_URL: 'https://example.test/db' }]) {
      const probes = fakeProbes();
      const result = await checkPostgres(env, probes);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('DATABASE_URL in .env is not set');
      expect(probes.urls).toEqual([]);
    }
  });

  it('explains each way the database can be unusable', async () => {
    const cases = [
      ['unreachable', 'not reachable: start Postgres and Temporal with `npm run trial:start`'],
      [
        'rejected',
        'the server refused the connection: check the user, password and database in DATABASE_URL',
      ],
      ['not-migrated', 'reachable but not migrated: run `npm run db:migrate`'],
    ] as const;
    for (const [kind, message] of cases) {
      const result = await checkPostgres(
        GOOD_ENV,
        fakeProbes({ appliedMigrations: () => Promise.resolve({ kind }) }),
      );
      expect(result).toEqual({ check: 'postgres', ok: false, message });
    }
  });
});

describe('migrationStatus', () => {
  const applied = (count: number) =>
    FILES.slice(0, count).map(({ name, checksum }) => ({ name, checksum }));

  it('counts pending migrations', () => {
    expect(migrationStatus(applied(1), FILES)).toEqual({
      check: 'postgres',
      ok: false,
      message: 'reachable, 1 of 2 migrations pending: run `npm run db:migrate`',
    });
    expect(migrationStatus([], FILES).message).toContain('2 of 2 migrations pending');
  });

  it('names a migration whose file changed after it was applied', () => {
    const rows = [...applied(1), { name: '0002_more.sql', checksum: 'edited' }];
    expect(migrationStatus(rows, FILES)).toMatchObject({
      ok: false,
      message: 'migration 0002_more.sql changed after it was applied',
    });
  });

  it('flags a database ahead of the checkout first', () => {
    const rows = [
      { name: '0001_initial.sql', checksum: 'edited' },
      { name: '0003_newer.sql', checksum: 'c3' },
    ];
    expect(migrationStatus(rows, FILES).message).toBe(
      'the database has migrations this checkout lacks: pull the latest code',
    );
  });

  it('is OK when every file is applied unchanged', () => {
    expect(migrationStatus(applied(2), FILES)).toEqual({
      check: 'postgres',
      ok: true,
      message: 'reachable, all 2 migrations applied',
    });
  });
});

describe('checkTemporal', () => {
  it("uses the worker's address and namespace", async () => {
    const probes = fakeProbes();
    await checkTemporal({}, probes);
    await checkTemporal(
      { TEMPORAL_ADDRESS: '127.0.0.1:7244', TEMPORAL_NAMESPACE: 'trial' },
      probes,
    );
    expect(probes.temporalTargets).toEqual([
      ['localhost:7233', 'default'],
      ['127.0.0.1:7244', 'trial'],
    ]);
  });

  it('tells a missing namespace from a server that does not answer', async () => {
    const missing = await checkTemporal(
      {},
      fakeProbes({ temporal: () => Promise.resolve({ kind: 'no-namespace' }) }),
    );
    expect(missing.message).toBe('answers, but the namespace in TEMPORAL_NAMESPACE does not exist');
    const down = await checkTemporal(
      {},
      fakeProbes({ temporal: () => Promise.resolve({ kind: 'unreachable' }) }),
    );
    expect(down.message).toBe(
      'no answer at TEMPORAL_ADDRESS: start Postgres and Temporal with `npm run trial:start`',
    );
  });

  it('names invalid worker settings instead of probing', async () => {
    const probes = fakeProbes();
    const result = await checkTemporal({ CODEWARDEN_SANDBOX_CPUS: '99' }, probes);
    expect(result).toEqual({
      check: 'temporal',
      ok: false,
      message: 'worker settings in .env are invalid: CODEWARDEN_SANDBOX_CPUS',
    });
    expect(probes.temporalTargets).toEqual([]);
  });
});

describe('checkDocker', () => {
  it('looks for the configured sandbox image', async () => {
    const probes = fakeProbes();
    await checkDocker({}, probes);
    await checkDocker({ CODEWARDEN_SANDBOX_IMAGE: 'registry.test/scanners:1.2' }, probes);
    expect(probes.images).toEqual(['codewarden-scanners:local', 'registry.test/scanners:1.2']);
  });

  it('needs the Docker sandbox mode', async () => {
    const probes = fakeProbes();
    const result = await checkDocker({ CODEWARDEN_SANDBOX: 'local' }, probes);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('set it to docker');
    expect(probes.images).toEqual([]);
  });

  it('refuses an image reference Docker could read as a flag', async () => {
    const probes = fakeProbes();
    const result = await checkDocker({ CODEWARDEN_SANDBOX_IMAGE: '--privileged' }, probes);
    expect(result.message).toBe('CODEWARDEN_SANDBOX_IMAGE is not an image reference');
    expect(probes.images).toEqual([]);
  });

  it('tells a stopped daemon from a missing image', async () => {
    const down = await checkDocker(
      {},
      fakeProbes({ docker: () => Promise.resolve({ kind: 'down' }) }),
    );
    expect(down.message).toBe('the Docker daemon does not answer: start Docker Desktop');
    const missing = await checkDocker(
      {},
      fakeProbes({ docker: () => Promise.resolve({ kind: 'up', image: 'missing' }) }),
    );
    expect(missing.message).toBe(
      'daemon up, but the sandbox image is missing: build it with `npm run sandbox:build`',
    );
  });
});

describe('checkOsvDatabase', () => {
  const withArchives = (archives: { ecosystem: string; modifiedMs: number }[]) =>
    fakeProbes({ osvArchives: () => Promise.resolve({ kind: 'listed', archives }) });

  it('needs CODEWARDEN_OSV_DB_DIR, as an absolute path', async () => {
    const unset = await checkOsvDatabase({}, fakeProbes());
    expect(unset.message).toContain('CODEWARDEN_OSV_DB_DIR is not set');
    const relative = fakeProbes();
    const result = await checkOsvDatabase(
      { CODEWARDEN_OSV_DB_DIR: '.codewarden/osv-db' },
      relative,
    );
    expect(result.message).toBe('CODEWARDEN_OSV_DB_DIR must be an absolute path');
    expect(relative.dirs).toEqual([]);
  });

  it('accepts Windows and POSIX absolute paths', async () => {
    for (const dir of ['C:\\codewarden\\osv-db', '/srv/osv-db']) {
      const probes = fakeProbes();
      const result = await checkOsvDatabase({ CODEWARDEN_OSV_DB_DIR: dir }, probes);
      expect(result.ok).toBe(true);
      expect(probes.dirs).toEqual([dir]);
    }
  });

  it('needs at least one all.zip', async () => {
    for (const probes of [
      fakeProbes({ osvArchives: () => Promise.resolve({ kind: 'no-directory' }) }),
      withArchives([]),
      withArchives([{ ecosystem: '../escape', modifiedMs: NOW }]),
    ]) {
      const result = await checkOsvDatabase(GOOD_ENV, probes);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('no all.zip in CODEWARDEN_OSV_DB_DIR');
    }
  });

  it('names every archive 7 days old or older', async () => {
    const result = await checkOsvDatabase(
      GOOD_ENV,
      withArchives([
        { ecosystem: 'npm', modifiedMs: NOW - OSV_MAX_AGE_MS },
        { ecosystem: 'PyPI', modifiedMs: NOW - DAY },
        { ecosystem: 'Go', modifiedMs: NOW - 30 * DAY },
      ]),
    );
    expect(result).toEqual({
      check: 'osv database',
      ok: false,
      message:
        'older than 7 days: Go, npm; refresh with `npm run osv-db:refresh -- <CODEWARDEN_OSV_DB_DIR> Go npm`',
    });
  });

  it('reports the oldest age when every archive is fresh', async () => {
    const result = await checkOsvDatabase(
      GOOD_ENV,
      withArchives([
        { ecosystem: 'npm', modifiedMs: NOW - DAY / 2 },
        { ecosystem: 'PyPI', modifiedMs: NOW - OSV_MAX_AGE_MS + 1000 },
      ]),
    );
    expect(result).toEqual({
      check: 'osv database',
      ok: true,
      message: '2 archives, the oldest refreshed 7.0 days ago',
    });
  });
});

describe('checkAppCredentials', () => {
  it('names missing variables', () => {
    const result = checkAppCredentials({ GITHUB_APP_ID: '123456' });
    expect(result).toEqual({
      check: 'app credentials',
      ok: false,
      message:
        'not set in .env: GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET, CODEWARDEN_WEBHOOK_PROXY_URL',
    });
  });

  it('names invalid variables, not their values', () => {
    const result = checkAppCredentials({
      ...GOOD_ENV,
      GITHUB_APP_ID: 'app-one',
      GITHUB_WEBHOOK_SECRET: 'too-short',
    });
    expect(result).toEqual({
      check: 'app credentials',
      ok: false,
      message: 'invalid in .env: GITHUB_APP_ID, GITHUB_WEBHOOK_SECRET',
    });
  });
});

describe('configErrorNames', () => {
  it("lists a ConfigError's variable names once each, sorted", () => {
    const error = new ConfigError(['B_VAR: bad', 'A_VAR: missing', 'B_VAR: too long']);
    expect(configErrorNames(error)).toBe('A_VAR, B_VAR');
    expect(configErrorNames(new Error('A_VAR: x'))).toBeUndefined();
  });
});
