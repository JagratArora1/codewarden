import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { ScannerTool } from '../finding.js';
import {
  parseVersion,
  ScannerRunError,
  VERSION_ARGS,
  type ScannerRunner,
  type ScannerRunOptions,
  type ScannerRunResult,
  type ScannerVersionOptions,
} from './runner.js';
import type { ScannerCommand } from './types.js';

/** How to start one scanner: an executable plus any arguments that go before the command's. */
export interface ScannerBinary {
  readonly command: string;
  /** For example `['-m', 'semgrep']` when the executable is a Python interpreter. */
  readonly prefixArgs?: readonly string[];
}

export interface LocalRunnerOptions {
  readonly binaries: Readonly<Record<ScannerTool, ScannerBinary>>;
  /** Wall-clock limit per run. Default 10 minutes. */
  readonly timeoutMs?: number;
  /** Largest stdout accepted; the scanner is killed past it. Default 64 MiB. */
  readonly maxOutputBytes?: number;
  /** How much of the end of stderr to keep for diagnostics. Default 16 KiB. */
  readonly stderrTailBytes?: number;
  /** The environment to pick allowed variables from. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Clock for durations (tests). */
  readonly now?: () => number;
}

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_STDERR_TAIL_BYTES = 16 * 1024;

/**
 * The only variables a scanner inherits: enough to find executables, a home and a temp
 * directory, and the locale. API keys, tokens, database URLs and scanner settings such as
 * GITLEAKS_CONFIG are never passed on. Windows needs SYSTEMROOT and friends for Python.
 */
export const ALLOWED_ENV_VARS: readonly string[] = [
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'SYSTEMROOT',
  'WINDIR',
  'APPDATA',
  'LOCALAPPDATA',
];

/** Build the scanner's environment: allowed variables (matched case-insensitively) plus extras. */
export function minimalEnv(
  source: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>>,
): Record<string, string> {
  const allowed = new Set(ALLOWED_ENV_VARS.map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(name.toUpperCase())) env[name] = value;
  }
  // Python (Semgrep) must not depend on the console code page for its output.
  env.PYTHONUTF8 = '1';
  return { ...env, ...extra };
}

/** Kill the scanner and anything it started (Semgrep runs semgrep-core as a child). */
function killTree(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      // Already gone, or not ours to kill: nothing else to do.
    });
    return;
  }
  try {
    // The child leads its own process group (spawned detached), so this reaches its children.
    process.kill(-pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

interface Captured {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderrTail: string;
}

/**
 * Development-only runner: scanners run as local processes with no isolation beyond a minimal
 * environment, a timeout and an output cap. Production scans use the Docker sandbox (task 6.2);
 * the worker's config refuses local execution there.
 */
export function createLocalRunner(options: LocalRunnerOptions): ScannerRunner {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const stderrTailBytes = options.stderrTailBytes ?? DEFAULT_STDERR_TAIL_BYTES;
  const sourceEnv = options.env ?? process.env;
  const now = options.now ?? Date.now;

  function execute(
    tool: ScannerTool,
    args: readonly string[],
    cwd: string | undefined,
    extraEnv: Readonly<Record<string, string>>,
    signal: AbortSignal | undefined,
  ): Promise<Captured> {
    const binary = options.binaries[tool];
    if (signal?.aborted === true) {
      return Promise.reject(new ScannerRunError(tool, 'cancelled'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (outcome: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        outcome();
      };
      // Cancelled by the caller: kill the scanner and its children, as on the timeout path.
      const onAbort = (): void => {
        killTree(child);
        settle(() => {
          reject(new ScannerRunError(tool, 'cancelled', { stderrTail: tail() }));
        });
      };

      const child = spawn(binary.command, [...(binary.prefixArgs ?? []), ...args], {
        ...(cwd === undefined ? {} : { cwd }),
        env: minimalEnv(sourceEnv, extraEnv),
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrTail = Buffer.alloc(0);
      const tail = (): string => stderrTail.toString('utf8');

      const timer = setTimeout(() => {
        killTree(child);
        settle(() => {
          reject(new ScannerRunError(tool, 'timeout', { stderrTail: tail() }));
        });
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxOutputBytes) {
          killTree(child);
          settle(() => {
            reject(new ScannerRunError(tool, 'output-too-large', { stderrTail: tail() }));
          });
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const joined = Buffer.concat([stderrTail, chunk]);
        stderrTail = joined.subarray(Math.max(0, joined.length - stderrTailBytes));
      });
      child.on('error', () => {
        settle(() => {
          reject(new ScannerRunError(tool, 'spawn-failed'));
        });
      });
      child.on('close', (code) => {
        settle(() => {
          resolve({
            exitCode: code,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderrTail: tail(),
          });
        });
      });
    });
  }

  return {
    async run(command: ScannerCommand, runOptions: ScannerRunOptions): Promise<ScannerRunResult> {
      const started = now();
      const captured = await execute(
        command.tool,
        command.args,
        runOptions.cwd,
        command.env,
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

    async version(tool: ScannerTool, versionOptions?: ScannerVersionOptions): Promise<string> {
      const captured = await execute(
        tool,
        VERSION_ARGS[tool],
        undefined,
        {},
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
    },
  };
}
