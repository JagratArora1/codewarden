import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Connection, isGrpcServiceError } from '@temporalio/client';
import { z } from 'zod';
import {
  DOCKER_CLIENT_ENV_VARS,
  DOCKER_CONTROL_TIMEOUT_MS,
  OSV_DB_SUBDIR,
  osvArchivePath,
  type Env,
} from '@codewarden/core';
import { createDatabase, readMigrations, type Database } from '@codewarden/db';
import type {
  DockerProbe,
  HealthzProbe,
  MigrationsProbe,
  OsvArchive,
  OsvProbe,
  TemporalProbe,
  TrialProbes,
} from './health.js';

/** The real I/O behind `npm run trial:health` and `npm run trial:start`. Every probe resolves. */

export interface CommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface CommandOptions {
  readonly timeoutMs: number;
  /** Per stream; past it the process is killed and the result is not `ok`. */
  readonly maxOutputBytes: number;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: CommandOptions,
) => Promise<CommandResult>;

/** `execFile` with an argument array (no shell), a timeout and an output cap. */
export const runCommand: CommandRunner = (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: options.maxOutputBytes,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        // Node kills the process both on a timeout and past maxBuffer; only the latter has a code.
        const timedOut =
          error !== null &&
          error.killed === true &&
          error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        resolve({ ok: error === null, stdout, stderr, timedOut });
      },
    );
  });

/**
 * Docker on Windows finds CLI plugins such as compose in `%ProgramFiles%\Docker\cli-plugins`:
 * without `ProgramFiles`, `docker compose` is an unknown command (checked 2026-11-26 with
 * Docker Desktop's CLI 29.9.2 and Compose 5.6.1).
 */
export const DOCKER_PLUGIN_ENV_VARS: readonly string[] = ['PROGRAMFILES'];

/**
 * The Docker CLI's environment: only what it needs to find the daemon, its config and its
 * plugins. `.env`'s App key, webhook secret and database URL are never passed on.
 */
export function dockerEnv(source: Env): Record<string, string> {
  const allowed = new Set(
    [...DOCKER_CLIENT_ENV_VARS, ...DOCKER_PLUGIN_ENV_VARS].map((name) => name.toUpperCase()),
  );
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(name.toUpperCase())) env[name] = value;
  }
  return env;
}

const PROBE_TIMEOUT_MS = 10_000;
/**
 * As long as the Docker runner allows its own control commands: on the busy trial PC, a plain
 * `docker version` took from 2 s to 28 s (2026-11-26).
 */
const DOCKER_TIMEOUT_MS = DOCKER_CONTROL_TIMEOUT_MS;
const MAX_HEALTHZ_BYTES = 16 * 1024;
const MAX_DOCKER_OUTPUT_BYTES = 64 * 1024;

/** The body as text, or undefined past `maxBytes` (the read stops there). */
async function readCapped(response: Response, maxBytes: number): Promise<string | undefined> {
  if (response.body === null) return '';
  const chunks: Buffer[] = [];
  let size = 0;
  const collect = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) {
        callback(new Error('the body is larger than the cap'));
        return;
      }
      chunks.push(chunk);
      callback();
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), collect);
  } catch {
    return undefined;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** `GET http://127.0.0.1:<port>/healthz`. Only loopback, no redirects, a capped body. */
export async function probeHealthz(
  port: number,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<HealthzProbe> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/healthz`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await readCapped(response, MAX_HEALTHZ_BYTES);
    let body: unknown;
    try {
      body = text === undefined ? undefined : JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { kind: 'answered', status: response.status, body };
  } catch {
    return { kind: 'unreachable' };
  }
}

// SQLSTATEs: undefined_table; invalid_password, invalid_authorization_specification and
// invalid_catalog_name (the database doesn't exist).
const UNDEFINED_TABLE = '42P01';
const REJECTED_CODES = new Set(['28P01', '28000', '3D000']);

/** What a postgres.js error means for the check. Its message is never used. */
export function classifyPostgresError(error: unknown): MigrationsProbe {
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  if (code === UNDEFINED_TABLE) return { kind: 'not-migrated' };
  if (code !== undefined && REJECTED_CODES.has(code)) return { kind: 'rejected' };
  return { kind: 'unreachable' };
}

const AppliedRowsSchema = z.array(z.object({ name: z.string(), checksum: z.string() }));

/** Read `codewarden_migrations` over one connection, closed afterwards. */
export async function probeMigrations(databaseUrl: string): Promise<MigrationsProbe> {
  let database: Database | undefined;
  try {
    database = createDatabase(databaseUrl, { maxConnections: 1 });
    const rows = await database.sql`SELECT name, checksum FROM codewarden_migrations`;
    return { kind: 'read', applied: AppliedRowsSchema.parse([...rows]) };
  } catch (error) {
    return classifyPostgresError(error);
  } finally {
    await database?.close().catch(() => undefined);
  }
}

/** gRPC status NOT_FOUND, which Temporal returns for an unknown namespace. */
const GRPC_NOT_FOUND = 5;

export function classifyTemporalError(error: unknown): TemporalProbe {
  if (!isGrpcServiceError(error)) return { kind: 'unreachable' };
  const code: number = error.code;
  return code === GRPC_NOT_FOUND ? { kind: 'no-namespace' } : { kind: 'unreachable' };
}

/**
 * Connect the way the worker does (address only, no TLS or API key) and describe the namespace,
 * with a deadline on both steps. The connection is always closed.
 */
export async function probeTemporal(
  address: string,
  namespace: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<TemporalProbe> {
  let connection: Connection | undefined;
  try {
    const opened = Connection.lazy({ address, connectTimeout: timeoutMs });
    connection = opened;
    await opened.ensureConnected();
    await opened.withDeadline(Date.now() + timeoutMs, () =>
      opened.workflowService.describeNamespace({ namespace }),
    );
    return { kind: 'ok' };
  } catch (error) {
    return classifyTemporalError(error);
  } finally {
    await connection?.close().catch(() => undefined);
  }
}

/** `docker version` for the daemon, then `docker image inspect` for the sandbox image. */
export async function probeDocker(
  image: string,
  run: CommandRunner = runCommand,
  env: Env = process.env,
): Promise<DockerProbe> {
  const options: CommandOptions = {
    timeoutMs: DOCKER_TIMEOUT_MS,
    maxOutputBytes: MAX_DOCKER_OUTPUT_BYTES,
    env: dockerEnv(env),
  };
  const server = await run('docker', ['version', '--format', '{{.Server.Version}}'], options);
  if (!server.ok || server.stdout.trim() === '') return { kind: 'down' };
  const inspect = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', image], options);
  return { kind: 'up', image: inspect.ok ? 'present' : 'missing' };
}

/** Every `<dir>/osv-scalibr/<ecosystem>/all.zip` with its modification time. */
export async function probeOsvArchives(dir: string): Promise<OsvProbe> {
  let ecosystems: string[];
  try {
    const entries = await readdir(join(dir, OSV_DB_SUBDIR), { withFileTypes: true });
    ecosystems = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return { kind: 'no-directory' };
  }
  const archives: OsvArchive[] = [];
  for (const ecosystem of ecosystems) {
    try {
      const info = await stat(osvArchivePath(dir, ecosystem));
      if (info.isFile()) archives.push({ ecosystem, modifiedMs: info.mtimeMs });
    } catch {
      // No archive for this ecosystem.
    }
  }
  return { kind: 'listed', archives };
}

export function createTrialProbes(env: Env = process.env): TrialProbes {
  return {
    healthz: (port) => probeHealthz(port),
    appliedMigrations: probeMigrations,
    migrationFiles: () => readMigrations(),
    temporal: (address, namespace) => probeTemporal(address, namespace),
    docker: (image) => probeDocker(image, runCommand, env),
    osvArchives: probeOsvArchives,
    now: () => Date.now(),
  };
}
