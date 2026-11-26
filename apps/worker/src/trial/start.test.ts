import { describe, expect, it } from 'vitest';
import type { CheckResult, TrialCheck } from './health.js';
import type { CommandResult } from './probes.js';
import {
  COMPOSE_UP_ARGS,
  composeEnv,
  migrateDatabase,
  outputTail,
  PREFLIGHT_CHECKS,
  startTrial,
  TEMPORAL_WAIT_MS,
  TRIAL_COMMANDS,
  type MigrateOutcome,
  type TrialStartDeps,
} from './start.js';

const composeOk: CommandResult = { ok: true, stdout: '', stderr: '', timedOut: false };
const migrated: MigrateOutcome = {
  kind: 'migrated',
  applied: [],
  alreadyApplied: ['0001_initial.sql'],
};
const okResult = (check: TrialCheck): CheckResult => ({ check, ok: true, message: 'fine' });

interface Harness {
  readonly deps: TrialStartDeps;
  readonly lines: string[];
  readonly steps: string[];
}

function harness(overrides: Partial<TrialStartDeps> = {}): Harness {
  const lines: string[] = [];
  const steps: string[] = [];
  let clock = 0;
  const deps: TrialStartDeps = {
    composeUp: () => {
      steps.push('compose');
      return Promise.resolve(composeOk);
    },
    migrate: () => {
      steps.push('migrate');
      return Promise.resolve(migrated);
    },
    check: (checks) => {
      steps.push(`check ${checks.join(',')}`);
      return Promise.resolve(checks.map(okResult));
    },
    print: (line) => {
      lines.push(line);
    },
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
    ...overrides,
  };
  return { deps, lines, steps };
}

describe('startTrial', () => {
  it('starts the services, migrates, checks, then prints the three commands', async () => {
    const { deps, lines, steps } = harness();
    expect(await startTrial(deps)).toBe(0);
    expect(steps).toEqual([
      'compose',
      'migrate',
      'check temporal',
      `check ${PREFLIGHT_CHECKS.join(',')}`,
    ]);
    expect(lines[0]).toBe(
      'Starting Postgres and Temporal: docker compose up --detach --wait --wait-timeout 180 postgres temporal',
    );
    expect(lines).toContain('Applied: none. Already applied: 0001_initial.sql.');
    expect(lines).toContain('Now run each of these in its own terminal, from the repo root:');
    expect(lines.slice(-4)).toEqual([
      '  npm run dev:receiver   # terminal 1: the webhook receiver on 127.0.0.1 (PORT, default 3000)',
      '  npm run dev:webhooks   # terminal 2: the smee.io relay to the receiver',
      '  npm run dev:worker     # terminal 3: checkout, scan in the sandbox, review',
      'Then check the whole stack, receiver included, with `npm run trial:health`.',
    ]);
  });

  it("doesn't check the receiver before it runs", () => {
    expect(PREFLIGHT_CHECKS).not.toContain('receiver');
    expect(TRIAL_COMMANDS).toHaveLength(3);
  });

  it('starts only the two services, detached, waiting until they are up', () => {
    expect(COMPOSE_UP_ARGS).toEqual([
      'compose',
      'up',
      '--detach',
      '--wait',
      '--wait-timeout',
      '180',
      'postgres',
      'temporal',
    ]);
  });

  it("stops with compose's last output when compose fails", async () => {
    const stderr = ['pulling', '', 'error during connect: is the docker daemon running?'].join(
      '\n',
    );
    const { deps, lines, steps } = harness({
      composeUp: () => Promise.resolve({ ok: false, stdout: '', stderr, timedOut: false }),
    });
    expect(await startTrial(deps)).toBe(1);
    expect(steps).toEqual([]);
    expect(lines.slice(1)).toEqual([
      'docker compose failed (is Docker Desktop running?). Its last output:',
      '  pulling',
      '  error during connect: is the docker daemon running?',
    ]);
  });

  it('says when compose ran out of time', async () => {
    const { deps, lines } = harness({
      composeUp: () =>
        Promise.resolve({ ok: false, stdout: 'waiting', stderr: '', timedOut: true }),
    });
    expect(await startTrial(deps)).toBe(1);
    expect(lines.slice(1)).toEqual([
      'docker compose did not finish in time. Its last output:',
      '  waiting',
    ]);
  });

  it('stops when the migrations fail', async () => {
    const { deps, lines, steps } = harness({
      migrate: () => Promise.resolve({ kind: 'failed', reason: 'PostgresError (42501)' }),
    });
    expect(await startTrial(deps)).toBe(1);
    // The overridden migrate records no step: only compose ran, and no check followed.
    expect(steps).toEqual(['compose']);
    expect(lines.at(-1)).toBe('Migrations failed: PostgresError (42501)');
  });

  it('waits for Temporal to answer, then gives up after a minute', async () => {
    let temporalChecks = 0;
    const { deps } = harness({
      check: (checks) => {
        if (checks.length === 1) temporalChecks += 1;
        return Promise.resolve(checks.map((check) => ({ check, ok: false, message: 'down' })));
      },
    });
    expect(await startTrial(deps)).toBe(1);
    expect(temporalChecks).toBe(TEMPORAL_WAIT_MS / 2_000 + 1);
  });

  it('stops waiting as soon as Temporal answers', async () => {
    let attempt = 0;
    const { deps, steps } = harness({
      check: (checks) => {
        steps.push(`check ${checks.join(',')}`);
        attempt += 1;
        return Promise.resolve(checks.map((check) => ({ check, ok: attempt >= 3, message: 'm' })));
      },
    });
    expect(await startTrial(deps)).toBe(0);
    expect(steps.filter((step) => step === 'check temporal')).toHaveLength(3);
  });

  it('still prints the commands, after the problems, when a check fails', async () => {
    const { deps, lines } = harness({
      check: (checks) =>
        Promise.resolve(
          checks.map((check) =>
            check === 'docker'
              ? { check, ok: false, message: 'the Docker daemon does not answer' }
              : okResult(check),
          ),
        ),
    });
    expect(await startTrial(deps)).toBe(1);
    expect(lines).toContain('PROBLEM  docker           the Docker daemon does not answer');
    expect(lines).toContain(
      'Fix the PROBLEM lines above, then run each of these in its own terminal, from the repo root:',
    );
    expect(lines.at(-1)).toBe(
      'Then check the whole stack, receiver included, with `npm run trial:health`.',
    );
  });
});

describe('composeEnv', () => {
  it("passes the Docker CLI's variables only and keeps compose away from .env", () => {
    expect(
      composeEnv({
        PATH: '/usr/bin',
        PROGRAMFILES: 'C:\\Program Files',
        GITHUB_APP_PRIVATE_KEY: 'key',
        DATABASE_URL: 'postgres://example.test/db',
      }),
    ).toEqual({
      PATH: '/usr/bin',
      PROGRAMFILES: 'C:\\Program Files',
      COMPOSE_DISABLE_ENV_FILE: '1',
    });
  });
});

describe('outputTail', () => {
  it('keeps the last non-empty lines', () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\r\n');
    expect(outputTail(text, 2)).toEqual(['line 28', 'line 29']);
    expect(outputTail('\n\n')).toEqual([]);
  });
});

describe('migrateDatabase', () => {
  it('fails without a postgres:// DATABASE_URL, naming only the variable', async () => {
    expect(await migrateDatabase({})).toEqual({
      kind: 'failed',
      reason: 'DATABASE_URL in .env is not set to a postgres:// URL',
    });
  });
});
