import { z } from 'zod';
import { ConfigError, isAbsolutePath, type Env } from '@codewarden/core';
import { loadDatabaseConfig, type Migration } from '@codewarden/db';
import {
  GITHUB_APP_CREDENTIAL_VARS,
  loadGitHubAppConfig,
  loadReceiverPort,
} from '@codewarden/github-app';
import { loadWorkerConfig, type WorkerConfig } from '../config.js';

/**
 * `npm run trial:health` (task 8.2, the v0.1 trial on Jagrat's PC): one line per part of the
 * review stack. The checks only read; the I/O lives in `probes.ts` and is injected, so every
 * decision here is tested without Docker, Postgres or Temporal.
 *
 * Every message is fixed text plus numbers, migration file names and ecosystem directory names.
 * No message quotes a variable's value or a dependency's error text, so the output never holds a
 * secret, a connection URL or the smee.io channel.
 */

export const TRIAL_CHECKS = [
  'receiver',
  'postgres',
  'temporal',
  'docker',
  'osv database',
  'app credentials',
] as const;
export type TrialCheck = (typeof TRIAL_CHECKS)[number];

export interface CheckResult {
  readonly check: TrialCheck;
  readonly ok: boolean;
  readonly message: string;
}

/** What the receiver's `GET /healthz` answered, or that nothing did. */
export type HealthzProbe =
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'answered'; readonly status: number; readonly body: unknown };

export interface AppliedMigration {
  readonly name: string;
  readonly checksum: string;
}

/** The `codewarden_migrations` rows, or why they couldn't be read. */
export type MigrationsProbe =
  | { readonly kind: 'read'; readonly applied: readonly AppliedMigration[] }
  /** Connected, but the table doesn't exist: `npm run db:migrate` never ran. */
  | { readonly kind: 'not-migrated' }
  /** The server refused the user, password or database. */
  | { readonly kind: 'rejected' }
  | { readonly kind: 'unreachable' };

export type TemporalProbe =
  { readonly kind: 'ok' } | { readonly kind: 'no-namespace' } | { readonly kind: 'unreachable' };

export type DockerProbe =
  { readonly kind: 'down' } | { readonly kind: 'up'; readonly image: 'present' | 'missing' };

export interface OsvArchive {
  readonly ecosystem: string;
  readonly modifiedMs: number;
}

export type OsvProbe =
  | { readonly kind: 'no-directory' }
  | { readonly kind: 'listed'; readonly archives: readonly OsvArchive[] };

/** The I/O behind the checks. Each probe resolves; failures are part of its result. */
export interface TrialProbes {
  healthz(port: number): Promise<HealthzProbe>;
  appliedMigrations(databaseUrl: string): Promise<MigrationsProbe>;
  migrationFiles(): Promise<readonly Migration[]>;
  temporal(address: string, namespace: string): Promise<TemporalProbe>;
  docker(image: string): Promise<DockerProbe>;
  osvArchives(dir: string): Promise<OsvProbe>;
  now(): number;
}

/** The OSV database counts as stale after this long (OSV publishes many times a day). */
export const OSV_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Upper bound for one check; each probe also has its own, shorter timeouts. The Docker check runs
 * two commands of up to a minute each on a busy PC.
 */
export const CHECK_TIMEOUT_MS = 150_000;

/** Variables the trial needs besides the App credentials: the relay's smee.io channel. */
export const TRIAL_RELAY_VAR = 'CODEWARDEN_WEBHOOK_PROXY_URL';

const HealthzBodySchema = z.object({
  status: z.literal('ok'),
  webhooks: z.enum(['configured', 'not configured']),
});

// Docker validates the reference itself; this only makes sure it can't be read as a flag.
const IMAGE_REFERENCE = /^[a-z0-9][A-Za-z0-9._/:@-]*$/u;
// Ecosystem directory names as `npm run osv-db:refresh` writes them (`npm`, `PyPI`, `crates.io`).
const ECOSYSTEM_NAME = /^[A-Za-z0-9][A-Za-z0-9.]{0,40}$/u;

const START_SERVICES = 'start Postgres and Temporal with `npm run trial:start`';

const ok = (check: TrialCheck, message: string): CheckResult => ({ check, ok: true, message });
const problem = (check: TrialCheck, message: string): CheckResult => ({
  check,
  ok: false,
  message,
});

/** The variable names a `ConfigError` complains about (its issues are `NAME: problem`). */
export function configErrorNames(error: unknown): string | undefined {
  if (!(error instanceof ConfigError)) return undefined;
  const names = new Set(error.issues.map((issue) => issue.split(':')[0]?.trim() ?? '(root)'));
  return [...names].sort().join(', ');
}

/** `loadWorkerConfig`, or the names of the variables it rejects. */
function workerConfig(env: Env): { config: WorkerConfig } | { invalid: string } {
  try {
    return { config: loadWorkerConfig(env) };
  } catch (error) {
    const names = configErrorNames(error);
    if (names === undefined) throw error;
    return { invalid: `worker settings in .env are invalid: ${names}` };
  }
}

export async function checkReceiver(env: Env, probes: TrialProbes): Promise<CheckResult> {
  let port: number;
  try {
    port = loadReceiverPort(env);
  } catch (error) {
    if (configErrorNames(error) === undefined) throw error;
    return problem('receiver', 'PORT in .env is not a port number');
  }
  const where = `127.0.0.1:${port}`;
  const answer = await probes.healthz(port);
  if (answer.kind === 'unreachable') {
    return problem('receiver', `nothing answers on ${where}: start \`npm run dev:receiver\``);
  }
  const body = HealthzBodySchema.safeParse(answer.body);
  if (answer.status !== 200 || !body.success) {
    return problem(
      'receiver',
      `${where}/healthz did not answer like codewarden's receiver: is another program on port ${port}?`,
    );
  }
  if (body.data.webhooks !== 'configured') {
    return problem(
      'receiver',
      'runs without the App credentials, so webhooks get 503: set them in .env and restart `npm run dev:receiver`',
    );
  }
  return ok('receiver', `answers on ${where}, webhooks configured`);
}

/** Compare the applied migrations with this checkout's files. */
export function migrationStatus(
  applied: readonly AppliedMigration[],
  files: readonly Migration[],
): CheckResult {
  const fileNames = new Set(files.map((file) => file.name));
  if (applied.some((row) => !fileNames.has(row.name))) {
    return problem(
      'postgres',
      'the database has migrations this checkout lacks: pull the latest code',
    );
  }
  const recorded = new Map(applied.map((row) => [row.name, row.checksum]));
  const changed = files.find((file) => {
    const checksum = recorded.get(file.name);
    return checksum !== undefined && checksum !== file.checksum;
  });
  if (changed !== undefined) {
    return problem('postgres', `migration ${changed.name} changed after it was applied`);
  }
  const pending = files.filter((file) => !recorded.has(file.name)).length;
  if (pending > 0) {
    return problem(
      'postgres',
      `reachable, ${pending} of ${files.length} migrations pending: run \`npm run db:migrate\``,
    );
  }
  return ok('postgres', `reachable, all ${files.length} migrations applied`);
}

export async function checkPostgres(env: Env, probes: TrialProbes): Promise<CheckResult> {
  let url: string;
  try {
    url = loadDatabaseConfig(env).url;
  } catch (error) {
    if (configErrorNames(error) === undefined) throw error;
    return problem(
      'postgres',
      'DATABASE_URL in .env is not set to a postgres:// URL (the trial uses the docker-compose Postgres)',
    );
  }
  const [result, files] = await Promise.all([
    probes.appliedMigrations(url),
    probes.migrationFiles(),
  ]);
  switch (result.kind) {
    case 'unreachable':
      return problem('postgres', `not reachable: ${START_SERVICES}`);
    case 'rejected':
      return problem(
        'postgres',
        'the server refused the connection: check the user, password and database in DATABASE_URL',
      );
    case 'not-migrated':
      return problem('postgres', 'reachable but not migrated: run `npm run db:migrate`');
    case 'read':
      return migrationStatus(result.applied, files);
  }
}

export async function checkTemporal(env: Env, probes: TrialProbes): Promise<CheckResult> {
  const loaded = workerConfig(env);
  if ('invalid' in loaded) return problem('temporal', loaded.invalid);
  const { address, namespace } = loaded.config.temporal;
  const answer = await probes.temporal(address, namespace);
  switch (answer.kind) {
    case 'unreachable':
      return problem('temporal', `no answer at TEMPORAL_ADDRESS: ${START_SERVICES}`);
    case 'no-namespace':
      return problem('temporal', 'answers, but the namespace in TEMPORAL_NAMESPACE does not exist');
    case 'ok':
      return ok('temporal', 'answers, and the review namespace exists');
  }
}

export async function checkDocker(env: Env, probes: TrialProbes): Promise<CheckResult> {
  const loaded = workerConfig(env);
  if ('invalid' in loaded) return problem('docker', loaded.invalid);
  const { mode, image } = loaded.config.sandbox;
  if (mode !== 'docker') {
    return problem(
      'docker',
      'CODEWARDEN_SANDBOX is local, which has no isolation: the trial scans in the Docker sandbox (set it to docker)',
    );
  }
  if (!IMAGE_REFERENCE.test(image)) {
    return problem('docker', 'CODEWARDEN_SANDBOX_IMAGE is not an image reference');
  }
  const answer = await probes.docker(image);
  if (answer.kind === 'down') {
    return problem('docker', 'the Docker daemon does not answer: start Docker Desktop');
  }
  if (answer.image === 'missing') {
    return problem(
      'docker',
      'daemon up, but the sandbox image is missing: build it with `npm run sandbox:build`',
    );
  }
  return ok('docker', 'daemon up, sandbox image present');
}

const days = (ms: number): string => (ms / (24 * 60 * 60 * 1000)).toFixed(1);

export async function checkOsvDatabase(env: Env, probes: TrialProbes): Promise<CheckResult> {
  const loaded = workerConfig(env);
  if ('invalid' in loaded) return problem('osv database', loaded.invalid);
  const dir = loaded.config.sandbox.osvDatabaseDir;
  const refresh = 'npm run osv-db:refresh -- <CODEWARDEN_OSV_DB_DIR> npm';
  if (dir === undefined) {
    return problem(
      'osv database',
      'CODEWARDEN_OSV_DB_DIR is not set: run `npm run osv-db:refresh -- .codewarden/osv-db npm` and set it to that directory as an absolute path',
    );
  }
  if (!isAbsolutePath(dir)) {
    return problem('osv database', 'CODEWARDEN_OSV_DB_DIR must be an absolute path');
  }
  const listing = await probes.osvArchives(dir);
  const archives =
    listing.kind === 'listed'
      ? listing.archives.filter((archive) => ECOSYSTEM_NAME.test(archive.ecosystem))
      : [];
  if (archives.length === 0) {
    return problem('osv database', `no all.zip in CODEWARDEN_OSV_DB_DIR: run \`${refresh}\``);
  }
  const now = probes.now();
  const stale = archives
    .filter((archive) => now - archive.modifiedMs >= OSV_MAX_AGE_MS)
    .map((archive) => archive.ecosystem)
    .sort();
  if (stale.length > 0) {
    return problem(
      'osv database',
      `older than 7 days: ${stale.join(', ')}; refresh with \`npm run osv-db:refresh -- <CODEWARDEN_OSV_DB_DIR> ${stale.join(' ')}\``,
    );
  }
  const oldest = Math.max(...archives.map((archive) => now - archive.modifiedMs));
  const count = archives.length === 1 ? '1 archive' : `${archives.length} archives`;
  return ok('osv database', `${count}, the oldest refreshed ${days(Math.max(0, oldest))} days ago`);
}

export function checkAppCredentials(env: Env): CheckResult {
  const required = [...GITHUB_APP_CREDENTIAL_VARS, TRIAL_RELAY_VAR];
  const missing = required.filter((name) => (env[name] ?? '') === '');
  if (missing.length > 0) {
    return problem('app credentials', `not set in .env: ${missing.join(', ')}`);
  }
  try {
    loadGitHubAppConfig(env);
  } catch (error) {
    const names = configErrorNames(error);
    if (names === undefined) throw error;
    return problem('app credentials', `invalid in .env: ${names}`);
  }
  return ok('app credentials', `${required.join(', ')} are set`);
}

/** Resolve with `fallback` if `work` takes longer than `ms`. */
async function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      resolve(fallback);
    }, ms);
    timer.unref();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const CHECK_RUNNERS: Readonly<
  Record<TrialCheck, (env: Env, probes: TrialProbes) => Promise<CheckResult> | CheckResult>
> = {
  receiver: checkReceiver,
  postgres: checkPostgres,
  temporal: checkTemporal,
  docker: checkDocker,
  'osv database': checkOsvDatabase,
  'app credentials': checkAppCredentials,
};

export interface RunChecksOptions {
  /** Default: all of `TRIAL_CHECKS`, in that order. */
  readonly checks?: readonly TrialCheck[];
  readonly timeoutMs?: number;
}

/**
 * Run the checks concurrently and return their results in order. A check that throws or runs
 * out of time is a problem with a fixed message; the error itself is never shown.
 */
export async function runTrialChecks(
  env: Env,
  probes: TrialProbes,
  options: RunChecksOptions = {},
): Promise<CheckResult[]> {
  const timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
  return Promise.all(
    (options.checks ?? TRIAL_CHECKS).map(async (check) => {
      try {
        return await withTimeout(
          Promise.resolve(CHECK_RUNNERS[check](env, probes)),
          timeoutMs,
          problem(check, `no result within ${Math.ceil(timeoutMs / 1000)} s`),
        );
      } catch {
        return problem(check, 'the check failed unexpectedly');
      }
    }),
  );
}

/** One output line: `OK       receiver         answers on ...`. */
export function formatCheck(result: CheckResult): string {
  return `${(result.ok ? 'OK' : 'PROBLEM').padEnd(8)} ${result.check.padEnd(16)} ${result.message}`;
}

export const allOk = (results: readonly CheckResult[]): boolean =>
  results.every((result) => result.ok);
