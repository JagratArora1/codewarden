import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { ScannerTool } from '../finding.js';
import type { ScannerBinary } from './local-runner.js';
import {
  parseVersion,
  ScannerRunError,
  VERSION_ARGS,
  type ScannerRunner,
  type ScannerRunOptions,
  type ScannerRunResult,
  type ScannerVersionOptions,
} from './runner.js';
import { ScannerConfigError, type ScannerCommand } from './types.js';
import { isAbsolutePath } from './util.js';

/**
 * The Docker sandbox runner (task 6.2, ARCHITECTURE §8.2, DECISIONS D-M6-2). Every scanner
 * command runs in a fresh container of the scanner image (docker/scanners.Dockerfile) with no
 * network, a read-only root and source, a small noexec /tmp, no capabilities, a non-root user
 * and memory, CPU, PID, time and output limits. The adapters' commands are used as they are:
 * the runner maps codewarden's rule paths onto the copies in the image and makes OSV-Scanner
 * use the mounted offline database.
 */

/** Where the checkout is mounted, read-only. Pass it as `scanDirectory`'s `root`. */
export const SANDBOX_SCAN_ROOT = '/src';
/** Where the image keeps codewarden's rules (a copy of `packages/core/rules/`). */
export const SANDBOX_RULES_DIR = '/opt/codewarden/rules';
/** Where the OSV offline database is mounted, read-only (the image's `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY`). */
export const SANDBOX_OSV_DB_DIR = '/osv-db';
/** `nobody:nogroup`: the scanners never run as root or as the image's own user. */
export const SANDBOX_USER = '65534:65534';
/** Label on every sandbox container, so leftovers can be found (`docker ps -a --filter label=...`). */
export const SANDBOX_LABEL = 'codewarden.sandbox';
/** The rules directory the adapters' default config paths point into. */
export const HOST_RULES_DIR = fileURLToPath(new URL('../../rules/', import.meta.url));

/** How each scanner starts inside the image (all three are on the image's PATH). */
export const SANDBOX_EXECUTABLES: Readonly<Record<ScannerTool, ScannerBinary>> = {
  semgrep: { command: 'semgrep' },
  gitleaks: { command: 'gitleaks' },
  'osv-scanner': { command: 'osv-scanner' },
};

export interface SandboxLimits {
  /** Memory limit in Docker's size syntax (`1g`). Swap is disabled (`--memory-swap` = memory). */
  readonly memory: string;
  /** CPU quota (`--cpus`). */
  readonly cpus: number;
  /** Maximum number of processes and threads (`--pids-limit`). */
  readonly pids: number;
  /** Size of the writable, noexec `/tmp` tmpfs. */
  readonly tmpSize: string;
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  memory: '1g',
  cpus: 1,
  pids: 256,
  tmpSize: '256m',
};

const DOCKER_SIZE = /^[1-9][0-9]{0,8}[bkmg]$/u;
const SandboxLimitsSchema = z
  .object({
    memory: z.string().regex(DOCKER_SIZE),
    cpus: z.number().positive().max(64),
    pids: z.number().int().min(16).max(65_536),
    tmpSize: z.string().regex(DOCKER_SIZE),
  })
  .strict();

/** A host path the adapters use and where the same files live in the image. */
export interface PathMapping {
  readonly host: string;
  readonly sandbox: string;
}

export const DEFAULT_PATH_MAPPINGS: readonly PathMapping[] = [
  { host: HOST_RULES_DIR, sandbox: SANDBOX_RULES_DIR },
];

/** A read-only bind mount. */
export interface SandboxMount {
  readonly source: string;
  readonly target: string;
}

/** Everything `docker create` needs for one sandboxed process. */
export interface SandboxSpec {
  readonly image: string;
  readonly name: string;
  /** The executable inside the image, then its arguments. */
  readonly command: readonly string[];
  readonly workdir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly limits: SandboxLimits;
  readonly mounts: readonly SandboxMount[];
  /** `--rm`. The runner always sets it; tests that inspect a stopped container don't. */
  readonly autoRemove: boolean;
}

// An image reference: lowercase repository path, optional tag, optional digest. It can't start
// with `-`, so Docker never reads it as a flag.
const IMAGE_REFERENCE =
  /^[a-z0-9][a-z0-9._/-]*(?::[0-9]+\/[a-z0-9._/-]+)?(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/u;
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
// `--mount` is parsed as CSV, so a comma or quote in a path could add options; control
// characters have no business in a path either.
// eslint-disable-next-line no-control-regex
const UNSAFE_MOUNT_CHARS = /[,"\u0000-\u001f\u007f]/u;

function sandboxPathProblem(path: string): string | undefined {
  if (!path.startsWith('/')) return 'is not absolute';
  if (posix.normalize(path) !== path || path.includes('/../') || path.endsWith('/..')) {
    return 'is not normalised';
  }
  return undefined;
}

/** True when `path` is `root` or inside it (both normalised POSIX paths). */
function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** Check a spec and turn it into `docker create` arguments. Throws `ScannerConfigError`. */
export function sandboxCreateArgs(spec: SandboxSpec): string[] {
  if (!IMAGE_REFERENCE.test(spec.image)) {
    throw new ScannerConfigError('sandbox: the image is not a valid image reference');
  }
  if (!CONTAINER_NAME.test(spec.name)) {
    throw new ScannerConfigError('sandbox: the container name is not valid');
  }
  const [executable] = spec.command;
  if (executable === undefined || executable === '' || executable.startsWith('-')) {
    throw new ScannerConfigError('sandbox: the command must start with an executable');
  }
  const limits = SandboxLimitsSchema.safeParse(spec.limits);
  if (!limits.success) {
    throw new ScannerConfigError(
      `sandbox: invalid limits (${limits.error.issues.map((issue) => issue.path.join('.')).join(', ')})`,
    );
  }
  const workdirProblem = sandboxPathProblem(spec.workdir);
  if (workdirProblem !== undefined) {
    throw new ScannerConfigError(`sandbox: the working directory ${workdirProblem}`);
  }
  for (const mount of spec.mounts) {
    if (!isAbsolutePath(mount.source) || UNSAFE_MOUNT_CHARS.test(mount.source)) {
      throw new ScannerConfigError(
        'sandbox: mount sources must be absolute paths without commas, quotes or control characters',
      );
    }
    const targetProblem = sandboxPathProblem(mount.target);
    if (targetProblem !== undefined || UNSAFE_MOUNT_CHARS.test(mount.target)) {
      throw new ScannerConfigError(`sandbox: a mount target ${targetProblem ?? 'is not safe'}`);
    }
    if (mount.target === '/' || isWithin('/tmp', mount.target) || isWithin(mount.target, '/tmp')) {
      throw new ScannerConfigError('sandbox: mounts may not cover / or /tmp');
    }
  }
  for (const name of Object.keys(spec.env)) {
    if (!ENV_NAME.test(name)) {
      throw new ScannerConfigError('sandbox: environment variable names must be identifiers');
    }
  }

  const { memory, cpus, pids, tmpSize } = limits.data;
  return [
    'create',
    '--name',
    spec.name,
    '--label',
    `${SANDBOX_LABEL}=1`,
    ...(spec.autoRemove ? ['--rm'] : []),
    // The worker pulls the pinned image ahead of time; a scan never pulls.
    '--pull',
    'never',
    // A minimal init as PID 1 reaps zombies and forwards signals.
    '--init',
    '--network',
    'none',
    '--read-only',
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,nodev,size=${tmpSize}`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    SANDBOX_USER,
    '--memory',
    memory,
    '--memory-swap',
    memory,
    '--pids-limit',
    String(pids),
    '--cpus',
    String(cpus),
    // Scanner output (gitleaks' includes raw secrets) is streamed to us, never written to the
    // host's container logs.
    '--log-driver',
    'none',
    ...spec.mounts.flatMap((mount) => [
      '--mount',
      `type=bind,source=${mount.source},target=${mount.target},readonly`,
    ]),
    '--workdir',
    spec.workdir,
    ...Object.entries(spec.env).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
    spec.image,
    ...spec.command,
  ];
}

/**
 * Map a host path from `mappings` onto its place in the image: `<HOST_RULES_DIR>semgrep/` becomes
 * `/opt/codewarden/rules/semgrep/`. Windows host paths compare case-insensitively. Anything
 * else is returned unchanged.
 */
export function toSandboxPath(
  arg: string,
  mappings: readonly PathMapping[] = DEFAULT_PATH_MAPPINGS,
): string {
  for (const mapping of mappings) {
    const windows = /^[A-Za-z]:[\\/]/u.test(mapping.host);
    const slashes = (path: string): string => (windows ? path.replaceAll('\\', '/') : path);
    if (!windows && !mapping.host.startsWith('/')) continue;
    if (windows !== /^[A-Za-z]:[\\/]/u.test(arg) || (!windows && !arg.startsWith('/'))) continue;

    const host = posix.normalize(slashes(mapping.host)).replace(/\/+$/u, '');
    const candidate = posix.normalize(slashes(arg));
    const trailing = candidate.endsWith('/') ? '/' : '';
    const bare = candidate.replace(/\/+$/u, '');
    const fold = (path: string): string => (windows ? path.toLowerCase() : path);
    if (fold(bare) === fold(host)) return `${mapping.sandbox}${trailing}`;
    if (fold(bare).startsWith(`${fold(host)}/`)) {
      return `${posix.join(mapping.sandbox, bare.slice(host.length + 1))}${trailing}`;
    }
  }
  return arg;
}

/**
 * The command line inside the container for an adapter's command: the scanner's executable,
 * its arguments with host rule paths mapped into the image, and `--offline` for OSV-Scanner,
 * which has no network in the sandbox and reads the mounted database instead (OSV-Scanner's
 * `--offline` also turns off transitive dependency resolution, which needs the network).
 */
export function sandboxCommand(
  command: ScannerCommand,
  mappings: readonly PathMapping[] = DEFAULT_PATH_MAPPINGS,
  executable: ScannerBinary = SANDBOX_EXECUTABLES[command.tool],
): string[] {
  const args = command.args.map((arg) => toSandboxPath(arg, mappings));
  if (command.tool === 'osv-scanner' && !args.includes('--offline')) {
    if (args[0] !== 'scan' || args[1] !== 'source') {
      throw new ScannerConfigError('osv-scanner: the sandbox runs only `scan source` commands');
    }
    args.splice(2, 0, '--offline');
  }
  return [executable.command, ...(executable.prefixArgs ?? []), ...args];
}

/**
 * Variables the Docker CLI itself may see (to find the daemon and its own config). None of
 * them reach the container: its environment is only the image's plus the command's `--env`s.
 */
export const DOCKER_CLIENT_ENV_VARS: readonly string[] = [
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'SYSTEMROOT',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'DOCKER_API_VERSION',
];

function dockerClientEnv(source: Readonly<Record<string, string | undefined>>) {
  const allowed = new Set(DOCKER_CLIENT_ENV_VARS.map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(name.toUpperCase())) env[name] = value;
  }
  return env;
}

export interface DockerRunnerOptions {
  /** The scanner image. In production, pin it by digest (`...@sha256:<digest>`). */
  readonly image: string;
  /** Absolute host path of the checkout to scan, mounted read-only at `SANDBOX_SCAN_ROOT`. */
  readonly sourceDir: string;
  /**
   * Absolute host path of the OSV offline database (`osv-scalibr/<ecosystem>/all.zip` inside),
   * mounted read-only at `SANDBOX_OSV_DB_DIR`. Without it, OSV-Scanner runs fail.
   */
  readonly osvDatabaseDir?: string;
  readonly limits?: Partial<SandboxLimits>;
  /** Wall-clock limit per scanner run, container start included. Default 10 minutes. */
  readonly timeoutMs?: number;
  /** Largest stdout accepted; the container is removed past it. Default 64 MiB. */
  readonly maxOutputBytes?: number;
  /** How much of the end of stderr to keep for diagnostics. Default 16 KiB. */
  readonly stderrTailBytes?: number;
  /** How to start the Docker CLI. Default `docker` from PATH. */
  readonly docker?: ScannerBinary;
  /** Host paths to map into the image. Default: codewarden's rules directory. */
  readonly pathMappings?: readonly PathMapping[];
  /**
   * How a scanner starts inside the image, per tool. Default `SANDBOX_EXECUTABLES`. The
   * integration tests use it to run probes (`sh`, `python3`) under the same flags.
   */
  readonly executables?: Partial<Record<ScannerTool, ScannerBinary>>;
  /** Container names are `<prefix>-<tool>-<uuid>`. Default `codewarden`. */
  readonly namePrefix?: string;
  /** The environment to pick the Docker CLI's variables from. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Clock for durations (tests). */
  readonly now?: () => number;
}

export const DOCKER_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const DOCKER_DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const DOCKER_DEFAULT_STDERR_TAIL_BYTES = 16 * 1024;
/** Limit for the Docker CLI's own housekeeping calls (`create`, `rm`). */
export const DOCKER_CONTROL_TIMEOUT_MS = 60 * 1000;
const CONTAINER_ID = /^[0-9a-f]{64}$/u;

type Outcome =
  | { readonly kind: 'exit'; readonly exitCode: number | null; readonly stdout: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'output-too-large' }
  | { readonly kind: 'spawn-failed' }
  | { readonly kind: 'cancelled' };

interface Captured {
  readonly outcome: Outcome;
  readonly stderrTail: string;
}

interface ProcessLimits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly stderrTailBytes: number;
}

/**
 * Create and run sandboxed processes with the Docker CLI. `create` returns the container ID
 * before anything runs, so a timeout can always remove the container (a killed `docker run`
 * client would leave its container running).
 */
function dockerClient(options: {
  readonly docker: ScannerBinary;
  readonly env: Record<string, string>;
  readonly stderrTailBytes: number;
}) {
  /**
   * Run the Docker CLI. `signal` (only for `start`) kills the client like the timeout does; the
   * caller then removes the container. Housekeeping calls (`create`, `rm`) are never cancelled,
   * so a cancelled scan still cleans up.
   */
  function invoke(
    args: readonly string[],
    limits: ProcessLimits,
    signal?: AbortSignal,
  ): Promise<Captured> {
    if (signal?.aborted === true) {
      return Promise.resolve({ outcome: { kind: 'cancelled' }, stderrTail: '' });
    }
    return new Promise((resolve) => {
      let settled = false;
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrTail = Buffer.alloc(0);
      const finish = (outcome: Outcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({ outcome, stderrTail: stderrTail.toString('utf8') });
      };
      const onAbort = (): void => {
        child.kill('SIGKILL');
        finish({ kind: 'cancelled' });
      };

      const child = spawn(options.docker.command, [...(options.docker.prefixArgs ?? []), ...args], {
        env: options.env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ kind: 'timeout' });
      }, limits.timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > limits.maxOutputBytes) {
          child.kill('SIGKILL');
          finish({ kind: 'output-too-large' });
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const joined = Buffer.concat([stderrTail, chunk]);
        stderrTail = joined.subarray(Math.max(0, joined.length - limits.stderrTailBytes));
      });
      child.on('error', () => {
        finish({ kind: 'spawn-failed' });
      });
      child.on('close', (code) => {
        finish({
          kind: 'exit',
          exitCode: code,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        });
      });
    });
  }

  const control: ProcessLimits = {
    timeoutMs: DOCKER_CONTROL_TIMEOUT_MS,
    maxOutputBytes: 64 * 1024,
    stderrTailBytes: options.stderrTailBytes,
  };

  /** `docker rm --force`: stop and remove, ignoring "no such container". */
  async function remove(idOrName: string): Promise<void> {
    await invoke(['rm', '--force', idOrName], control);
  }

  /** `docker create`; resolves to the container ID, or to the failure. */
  async function create(
    spec: SandboxSpec,
  ): Promise<{ readonly id: string } | { readonly id: undefined; readonly stderrTail: string }> {
    const captured = await invoke(sandboxCreateArgs(spec), control);
    const { outcome } = captured;
    const id = outcome.kind === 'exit' && outcome.exitCode === 0 ? outcome.stdout.trim() : '';
    if (CONTAINER_ID.test(id)) return { id };
    // The daemon may have created it before the client gave up: remove it by name.
    await remove(spec.name);
    return { id: undefined, stderrTail: captured.stderrTail };
  }

  /** `docker start --attach`: the container's stdout, stderr tail and exit code. */
  function start(id: string, limits: ProcessLimits, signal?: AbortSignal): Promise<Captured> {
    return invoke(['start', '--attach', id], limits, signal);
  }

  return { create, start, remove };
}

/**
 * Production runner: each scanner command runs in a fresh, hardened container of the scanner
 * image, with `sourceDir` mounted read-only at `/src`. Bind one runner to one checkout, and pass
 * `SANDBOX_SCAN_ROOT` as `scanDirectory`'s `root`, so that the paths scanners report resolve:
 *
 *   const runner = createDockerRunner({ image, sourceDir: checkout, osvDatabaseDir });
 *   await scanDirectory({ root: SANDBOX_SCAN_ROOT, runner, diff });
 */
export function createDockerRunner(options: DockerRunnerOptions): ScannerRunner {
  if (!isAbsolutePath(options.sourceDir)) {
    throw new ScannerConfigError('sandbox: sourceDir must be an absolute path');
  }
  if (options.osvDatabaseDir !== undefined && !isAbsolutePath(options.osvDatabaseDir)) {
    throw new ScannerConfigError('sandbox: osvDatabaseDir must be an absolute path');
  }
  const limits: SandboxLimits = { ...DEFAULT_SANDBOX_LIMITS, ...options.limits };
  const timeoutMs = options.timeoutMs ?? DOCKER_DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DOCKER_DEFAULT_MAX_OUTPUT_BYTES;
  const stderrTailBytes = options.stderrTailBytes ?? DOCKER_DEFAULT_STDERR_TAIL_BYTES;
  const mappings = options.pathMappings ?? DEFAULT_PATH_MAPPINGS;
  const executables = { ...SANDBOX_EXECUTABLES, ...options.executables };
  const namePrefix = options.namePrefix ?? 'codewarden';
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/u.test(namePrefix)) {
    throw new ScannerConfigError(
      'sandbox: namePrefix must be lowercase letters, digits and dashes',
    );
  }
  const now = options.now ?? Date.now;
  const docker = dockerClient({
    docker: options.docker ?? { command: 'docker' },
    env: dockerClientEnv(options.env ?? process.env),
    stderrTailBytes,
  });

  const sourceMount: SandboxMount = { source: options.sourceDir, target: SANDBOX_SCAN_ROOT };
  const osvMount: SandboxMount | undefined =
    options.osvDatabaseDir === undefined
      ? undefined
      : { source: options.osvDatabaseDir, target: SANDBOX_OSV_DB_DIR };
  // Fail at construction, not mid-scan, if the image, limits or paths can't be used.
  sandboxCreateArgs({
    image: options.image,
    name: 'codewarden-check',
    command: ['true'],
    workdir: SANDBOX_SCAN_ROOT,
    env: {},
    limits,
    mounts: osvMount === undefined ? [sourceMount] : [sourceMount, osvMount],
    autoRemove: true,
  });

  async function execute(
    tool: ScannerTool,
    command: readonly string[],
    workdir: string,
    env: Readonly<Record<string, string>>,
    mounts: readonly SandboxMount[],
    signal: AbortSignal | undefined,
  ): Promise<{ readonly exitCode: number | null; readonly stdout: string; stderrTail: string }> {
    if (signal?.aborted === true) throw new ScannerRunError(tool, 'cancelled');
    const spec: SandboxSpec = {
      image: options.image,
      name: `${namePrefix}-${tool}-${randomUUID()}`,
      command,
      workdir,
      env,
      limits,
      mounts,
      autoRemove: true,
    };
    const started = now();
    const created = await docker.create(spec);
    if (created.id === undefined) {
      throw new ScannerRunError(tool, 'spawn-failed', { stderrTail: created.stderrTail });
    }
    const remaining = Math.max(1, timeoutMs - (now() - started));
    // Cancelled while `create` ran: `start` returns at once, and the created container is removed.
    const { outcome, stderrTail } = await docker.start(
      created.id,
      { timeoutMs: remaining, maxOutputBytes, stderrTailBytes },
      signal,
    );
    if (outcome.kind !== 'exit') {
      // The client is gone (timed out, over the cap or cancelled), but the container may still be
      // running, or created and never started: remove it before reporting.
      await docker.remove(created.id);
      throw new ScannerRunError(tool, outcome.kind, { stderrTail });
    }
    return { exitCode: outcome.exitCode, stdout: outcome.stdout, stderrTail };
  }

  const versions = new Map<ScannerTool, Promise<string>>();

  return {
    async run(command: ScannerCommand, runOptions: ScannerRunOptions): Promise<ScannerRunResult> {
      const workdir = runOptions.cwd;
      if (sandboxPathProblem(workdir) !== undefined || !isWithin(workdir, SANDBOX_SCAN_ROOT)) {
        throw new ScannerConfigError(
          `sandbox: cwd must be ${SANDBOX_SCAN_ROOT} or a directory inside it (the scan root as the scanners see it)`,
        );
      }
      const mounts = [sourceMount];
      if (command.tool === 'osv-scanner') {
        if (osvMount === undefined) {
          throw new ScannerRunError(command.tool, 'spawn-failed', {
            stderrTail: 'codewarden: no OSV offline database is configured for the sandbox',
          });
        }
        mounts.push(osvMount);
      }
      const started = now();
      const captured = await execute(
        command.tool,
        sandboxCommand(command, mappings, executables[command.tool]),
        workdir,
        command.env,
        mounts,
        runOptions.signal,
      );
      if (captured.exitCode === null || !command.okExitCodes.includes(captured.exitCode)) {
        throw new ScannerRunError(command.tool, 'exit-code', {
          exitCode: captured.exitCode,
          stderrTail: captured.stderrTail,
        });
      }
      return {
        tool: command.tool,
        exitCode: captured.exitCode,
        stdout: captured.stdout,
        stderrTail: captured.stderrTail,
        durationMs: now() - started,
      };
    },

    version(tool: ScannerTool, versionOptions?: ScannerVersionOptions): Promise<string> {
      // The image is fixed for the runner's lifetime, so each version is asked for once. A
      // cancelled lookup fails like any other and is not cached; whoever shares it fails too.
      const cached = versions.get(tool);
      if (cached !== undefined) return cached;
      const pending = (async () => {
        const captured = await execute(
          tool,
          [
            executables[tool].command,
            ...(executables[tool].prefixArgs ?? []),
            ...VERSION_ARGS[tool],
          ],
          SANDBOX_SCAN_ROOT,
          {},
          [],
          versionOptions?.signal,
        );
        const version = captured.exitCode === 0 ? parseVersion(captured.stdout) : undefined;
        if (version === undefined) {
          throw new ScannerRunError(tool, 'exit-code', {
            exitCode: captured.exitCode,
            stderrTail: captured.stderrTail,
          });
        }
        return version;
      })();
      versions.set(tool, pending);
      // A failed lookup is not cached: the next call asks again.
      pending.catch(() => {
        versions.delete(tool);
      });
      return pending;
    },
  };
}

// The sandbox's OSV offline database, re-exported so the package index has one sandbox block.
export {
  DEFAULT_OSV_ECOSYSTEMS,
  md5FromGoogHash,
  OSV_DB_BASE_URL,
  OSV_DB_MAX_ARCHIVE_BYTES,
  OSV_DB_SUBDIR,
  osvArchivePath,
  OsvDatabaseError,
  refreshOsvDatabase,
  type OsvArchiveRefresh,
  type RefreshOsvDatabaseOptions,
} from './osv-database.js';
