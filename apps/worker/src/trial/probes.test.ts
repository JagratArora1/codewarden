import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyPostgresError,
  classifyTemporalError,
  dockerEnv,
  probeDocker,
  probeHealthz,
  probeMigrations,
  probeOsvArchives,
  probeTemporal,
  runCommand,
  type CommandOptions,
  type CommandResult,
} from './probes.js';

const errorWithCode = (code: string): Error => Object.assign(new Error('driver text'), { code });

describe('probeHealthz', () => {
  it('asks loopback on the port, without following redirects, and parses the JSON', async () => {
    const seen: { url: string; redirect: RequestInit['redirect'] }[] = [];
    const fakeFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      seen.push({
        url: input instanceof Request ? input.url : input.toString(),
        redirect: init?.redirect,
      });
      return Promise.resolve(Response.json({ status: 'ok', webhooks: 'configured' }));
    };
    const answer = await probeHealthz(4321, fakeFetch);
    expect(seen).toEqual([{ url: 'http://127.0.0.1:4321/healthz', redirect: 'manual' }]);
    expect(answer).toEqual({
      kind: 'answered',
      status: 200,
      body: { status: 'ok', webhooks: 'configured' },
    });
  });

  it('keeps the status of a non-JSON or oversized answer, without its body', async () => {
    const answer = (response: Response) => probeHealthz(3000, () => Promise.resolve(response));
    expect(await answer(new Response('not json', { status: 502 }))).toEqual({
      kind: 'answered',
      status: 502,
      body: undefined,
    });
    expect(await answer(new Response(JSON.stringify({ pad: 'x'.repeat(40_000) })))).toEqual({
      kind: 'answered',
      status: 200,
      body: undefined,
    });
  });

  it('is unreachable when the request fails', async () => {
    const answer = await probeHealthz(3000, () => Promise.reject(new TypeError('fetch failed')));
    expect(answer).toEqual({ kind: 'unreachable' });
  });
});

describe('classifyPostgresError', () => {
  it('tells a missing table and a refused login from an unreachable server', () => {
    expect(classifyPostgresError(errorWithCode('42P01'))).toEqual({ kind: 'not-migrated' });
    for (const code of ['28P01', '28000', '3D000']) {
      expect(classifyPostgresError(errorWithCode(code))).toEqual({ kind: 'rejected' });
    }
    for (const error of [errorWithCode('ECONNREFUSED'), new Error('x'), 'not an error']) {
      expect(classifyPostgresError(error)).toEqual({ kind: 'unreachable' });
    }
  });
});

describe('classifyTemporalError', () => {
  const grpcError = (code: number): Error =>
    Object.assign(new Error('grpc text'), { code, details: 'details', metadata: {} });

  it('reads gRPC NOT_FOUND as a missing namespace and anything else as unreachable', () => {
    expect(classifyTemporalError(grpcError(5))).toEqual({ kind: 'no-namespace' });
    expect(classifyTemporalError(grpcError(14))).toEqual({ kind: 'unreachable' });
    expect(classifyTemporalError(new Error('Failed to connect'))).toEqual({ kind: 'unreachable' });
  });
});

describe('dockerEnv', () => {
  it('keeps only what the Docker CLI and its plugins need, matching names in any case', () => {
    const env = dockerEnv({
      PATH: '/usr/bin',
      ProgramFiles: 'C:\\Program Files',
      DOCKER_HOST: 'npipe:////./pipe/docker_engine',
      DATABASE_URL: ['postgres://user', 'pass@host/db'].join(':'),
      GITHUB_WEBHOOK_SECRET: 'secret',
      GITHUB_APP_PRIVATE_KEY: 'key',
      UNSET: undefined,
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      ProgramFiles: 'C:\\Program Files',
      DOCKER_HOST: 'npipe:////./pipe/docker_engine',
    });
  });
});

describe('probeDocker', () => {
  interface Call {
    command: string;
    args: readonly string[];
    options: CommandOptions;
  }

  function fakeRunner(results: CommandResult[]) {
    const calls: Call[] = [];
    const run = (command: string, args: readonly string[], options: CommandOptions) => {
      calls.push({ command, args, options });
      const result = results.shift();
      if (result === undefined) throw new Error('unexpected command');
      return Promise.resolve(result);
    };
    return { run, calls };
  }
  const done = (stdout: string): CommandResult => ({
    ok: true,
    stdout,
    stderr: '',
    timedOut: false,
  });
  const failed: CommandResult = { ok: false, stdout: '', stderr: 'error', timedOut: false };

  it('asks the daemon for its version, then inspects the image', async () => {
    const { run, calls } = fakeRunner([done('29.9.2\n'), done('sha256:abc\n')]);
    const answer = await probeDocker('codewarden-scanners:local', run, {
      PATH: '/usr/bin',
      GITHUB_WEBHOOK_SECRET: 'secret',
    });
    expect(answer).toEqual({ kind: 'up', image: 'present' });
    expect(calls.map((call) => [call.command, ...call.args])).toEqual([
      ['docker', 'version', '--format', '{{.Server.Version}}'],
      ['docker', 'image', 'inspect', '--format', '{{.Id}}', 'codewarden-scanners:local'],
    ]);
    for (const call of calls) {
      expect(call.options.env).toEqual({ PATH: '/usr/bin' });
      expect(call.options.timeoutMs).toBeGreaterThan(0);
      expect(call.options.maxOutputBytes).toBeGreaterThan(0);
    }
  });

  it('is down when the version command fails or prints no server version', async () => {
    for (const result of [failed, done('\n')]) {
      const { run, calls } = fakeRunner([result]);
      expect(await probeDocker('img', run, {})).toEqual({ kind: 'down' });
      expect(calls).toHaveLength(1);
    }
  });

  it('reports a missing image', async () => {
    const { run } = fakeRunner([done('29.9.2'), failed]);
    expect(await probeDocker('img', run, {})).toEqual({ kind: 'up', image: 'missing' });
  });
});

describe('probeOsvArchives', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codewarden-trial-osv-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists each ecosystem that has an all.zip, with its modification time', async () => {
    const npm = join(dir, 'osv-scalibr', 'npm');
    mkdirSync(npm, { recursive: true });
    writeFileSync(join(npm, 'all.zip'), 'zip');
    const when = new Date('2026-11-20T00:00:00Z');
    utimesSync(join(npm, 'all.zip'), when, when);
    mkdirSync(join(dir, 'osv-scalibr', 'PyPI'));
    mkdirSync(join(dir, 'osv-scalibr', 'Go', 'all.zip'), { recursive: true });
    writeFileSync(join(dir, 'osv-scalibr', 'stray.zip'), 'zip');

    const listing = await probeOsvArchives(dir);
    expect(listing.kind).toBe('listed');
    if (listing.kind !== 'listed') return;
    expect(listing.archives.map((archive) => archive.ecosystem)).toEqual(['npm']);
    expect(Math.abs((listing.archives[0]?.modifiedMs ?? 0) - when.getTime())).toBeLessThan(2_000);
  });

  it('reports a directory without the osv-scalibr layout', async () => {
    expect(await probeOsvArchives(join(dir, 'missing'))).toEqual({ kind: 'no-directory' });
    expect(await probeOsvArchives(dir)).toEqual({ kind: 'no-directory' });
  });
});

describe('runCommand', () => {
  // Enough for Node to start on Windows; nothing else from the test environment.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && ['PATH', 'SYSTEMROOT'].includes(entry[0].toUpperCase()),
    ),
  );
  const options: CommandOptions = { timeoutMs: 10_000, maxOutputBytes: 1024, env };

  it('runs a program with an argument array and returns its output', async () => {
    const result = await runCommand(
      process.execPath,
      ['-e', 'process.stdout.write(process.argv[1] ?? "")', 'a "quoted" & piped | arg'],
      options,
    );
    expect(result).toEqual({
      ok: true,
      stdout: 'a "quoted" & piped | arg',
      stderr: '',
      timedOut: false,
    });
  });

  it('is not ok on a non-zero exit, on a timeout or past the output cap', async () => {
    const exit = await runCommand(process.execPath, ['-e', 'process.exit(3)'], options);
    expect(exit).toMatchObject({ ok: false, timedOut: false });
    const slow = await runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
      ...options,
      timeoutMs: 300,
    });
    expect(slow).toMatchObject({ ok: false, timedOut: true });
    const loud = await runCommand(
      process.execPath,
      ['-e', 'process.stdout.write("x".repeat(4096))'],
      options,
    );
    expect(loud).toMatchObject({ ok: false, timedOut: false });
  });

  it('is not ok when the program does not exist', async () => {
    const result = await runCommand('codewarden-no-such-program', [], options);
    expect(result).toMatchObject({ ok: false, timedOut: false });
  });
});

/**
 * The real probes against the docker-compose services, like the other integration tests: only
 * with DATABASE_URL or TEMPORAL_ADDRESS set (the CI `services` job sets both).
 */
const databaseUrl = process.env.DATABASE_URL ?? '';
const temporalAddress = process.env.TEMPORAL_ADDRESS ?? '';

describe.skipIf(databaseUrl === '')('probeMigrations (Postgres)', { timeout: 30_000 }, () => {
  it('reads the migrations table, or finds it missing', async () => {
    const answer = await probeMigrations(databaseUrl);
    expect(['read', 'not-migrated']).toContain(answer.kind);
  });

  it('reports a wrong password and a missing database as refused', async () => {
    const wrongPassword = new URL(databaseUrl);
    wrongPassword.password = ['wrong', 'password'].join('-');
    expect(await probeMigrations(wrongPassword.toString())).toEqual({ kind: 'rejected' });
    const noDatabase = new URL(databaseUrl);
    noDatabase.pathname = '/codewarden_no_such_database';
    expect(await probeMigrations(noDatabase.toString())).toEqual({ kind: 'rejected' });
  });
});

describe.skipIf(temporalAddress === '')('probeTemporal (Temporal)', { timeout: 30_000 }, () => {
  it('finds the default namespace and misses an unknown one', async () => {
    expect(await probeTemporal(temporalAddress, 'default')).toEqual({ kind: 'ok' });
    expect(await probeTemporal(temporalAddress, 'codewarden-no-such-namespace')).toEqual({
      kind: 'no-namespace',
    });
  });

  it('is unreachable when nothing listens', async () => {
    expect(await probeTemporal('127.0.0.1:1', 'default', 1_000)).toEqual({ kind: 'unreachable' });
  });
});
