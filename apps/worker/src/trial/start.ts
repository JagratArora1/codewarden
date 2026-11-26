import { ConfigError, type Env } from '@codewarden/core';
import { createDatabase, loadDatabaseConfig, MigrationError, migrate } from '@codewarden/db';
import { allOk, formatCheck, type CheckResult, type TrialCheck } from './health.js';
import { dockerEnv, type CommandResult } from './probes.js';

/**
 * `npm run trial:start` (task 8.2, the v0.1 trial on Jagrat's PC, D37): starts the docker-compose
 * Postgres and Temporal, applies the migrations, checks everything the three long-running
 * processes need, and prints the three commands to run, one per terminal.
 *
 * It doesn't start those three itself. From one script on Windows that means either sharing one
 * console (three interleaved JSON logs, and Ctrl+C reaching npm, tsx and node unreliably, which
 * can leave a worker polling) or opening windows through `cmd /c start`, a shell string, or
 * Windows Terminal, which isn't always installed. Three terminals keep each log readable and
 * each process stoppable on its own.
 */

/** `docker compose` arguments; `--wait` returns once Postgres is healthy and Temporal running. */
export const COMPOSE_UP_ARGS = [
  'compose',
  'up',
  '--detach',
  '--wait',
  '--wait-timeout',
  '180',
  'postgres',
  'temporal',
] as const;

/**
 * Compose's environment: the Docker CLI's, and `.env` switched off. Compose reads `.env` for
 * variable interpolation, and a line it can't parse is quoted in its error, value included
 * (checked 2026-11-26 with Compose 5.6.1), which `startTrial` would then print. The compose file
 * uses no variables, so nothing is lost.
 */
export function composeEnv(source: Env): Record<string, string> {
  return { ...dockerEnv(source), COMPOSE_DISABLE_ENV_FILE: '1' };
}

/** The three long-running processes, each in its own terminal at the repo root. */
export const TRIAL_COMMANDS = [
  'npm run dev:receiver   # terminal 1: the webhook receiver on 127.0.0.1 (PORT, default 3000)',
  'npm run dev:webhooks   # terminal 2: the smee.io relay to the receiver',
  'npm run dev:worker     # terminal 3: checkout, scan in the sandbox, review',
] as const;

/** Checks that make sense before the three processes run (the receiver isn't up yet). */
export const PREFLIGHT_CHECKS: readonly TrialCheck[] = [
  'postgres',
  'temporal',
  'docker',
  'osv database',
  'app credentials',
];

/** Temporal's dev server answers a few seconds after its container starts. */
export const TEMPORAL_WAIT_MS = 60_000;
const TEMPORAL_POLL_MS = 2_000;
const OUTPUT_TAIL_LINES = 15;

export type MigrateOutcome =
  | {
      readonly kind: 'migrated';
      readonly applied: readonly string[];
      readonly alreadyApplied: readonly string[];
    }
  | { readonly kind: 'failed'; readonly reason: string };

export interface TrialStartDeps {
  /** `docker compose` with `COMPOSE_UP_ARGS`, in the repo root. */
  readonly composeUp: () => Promise<CommandResult>;
  readonly migrate: () => Promise<MigrateOutcome>;
  readonly check: (checks: readonly TrialCheck[]) => Promise<CheckResult[]>;
  readonly print: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

/** The last non-empty lines of a command's output. */
export function outputTail(text: string, lines = OUTPUT_TAIL_LINES): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
    .slice(-lines);
}

const list = (names: readonly string[]): string => (names.length > 0 ? names.join(', ') : 'none');

/**
 * Apply pending migrations to `DATABASE_URL`, as `npm run db:migrate` does, in this process
 * (`npm` is a `.cmd` file on Windows, which `execFile` can't start without a shell). Reasons
 * name migrations or error classes, never the URL.
 */
export async function migrateDatabase(env: Env): Promise<MigrateOutcome> {
  let url: string;
  try {
    url = loadDatabaseConfig(env).url;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { kind: 'failed', reason: 'DATABASE_URL in .env is not set to a postgres:// URL' };
  }
  const database = createDatabase(url, { maxConnections: 1 });
  try {
    const result = await migrate(database.sql);
    return { kind: 'migrated', applied: result.applied, alreadyApplied: result.alreadyApplied };
  } catch (error) {
    const reason =
      error instanceof MigrationError
        ? error.message
        : error instanceof Error
          ? `${error.name}${'code' in error ? ` (${String(error.code)})` : ''}`
          : 'unknown error';
    return { kind: 'failed', reason };
  } finally {
    await database.close().catch(() => undefined);
  }
}

async function waitForTemporal(deps: TrialStartDeps): Promise<void> {
  const deadline = deps.now() + TEMPORAL_WAIT_MS;
  for (;;) {
    const [result] = await deps.check(['temporal']);
    if (result?.ok === true || deps.now() >= deadline) return;
    await deps.sleep(TEMPORAL_POLL_MS);
  }
}

/** Run the start sequence and return the process exit code (0 ready, 1 not). */
export async function startTrial(deps: TrialStartDeps): Promise<number> {
  deps.print(`Starting Postgres and Temporal: docker ${COMPOSE_UP_ARGS.join(' ')}`);
  const compose = await deps.composeUp();
  if (!compose.ok) {
    deps.print(
      compose.timedOut
        ? 'docker compose did not finish in time. Its last output:'
        : 'docker compose failed (is Docker Desktop running?). Its last output:',
    );
    for (const line of outputTail(compose.stderr === '' ? compose.stdout : compose.stderr)) {
      deps.print(`  ${line}`);
    }
    return 1;
  }
  deps.print('Postgres and Temporal are up.');

  deps.print('Applying database migrations.');
  const migration = await deps.migrate();
  if (migration.kind === 'failed') {
    deps.print(`Migrations failed: ${migration.reason}`);
    return 1;
  }
  deps.print(
    `Applied: ${list(migration.applied)}. Already applied: ${list(migration.alreadyApplied)}.`,
  );

  await waitForTemporal(deps);
  deps.print('Checking what the receiver, relay and worker need:');
  const results = await deps.check(PREFLIGHT_CHECKS);
  for (const result of results) deps.print(formatCheck(result));
  const ready = allOk(results);

  deps.print('');
  deps.print(
    ready
      ? 'Now run each of these in its own terminal, from the repo root:'
      : 'Fix the PROBLEM lines above, then run each of these in its own terminal, from the repo root:',
  );
  for (const command of TRIAL_COMMANDS) deps.print(`  ${command}`);
  deps.print('Then check the whole stack, receiver included, with `npm run trial:health`.');
  return ready ? 0 : 1;
}
