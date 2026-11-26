import type { ScannerTool } from '../finding.js';
import type { ScannerCommand } from './types.js';

/**
 * Runs scanner commands. Two implementations: the local-exec runner (development only; the worker
 * refuses it in production) and the Docker sandbox runner (task 6.2). Both take the same
 * `ScannerCommand`s from the adapters, so scanning logic doesn't depend on where it runs.
 */
export interface ScannerRunner {
  /** Run one scanner in `cwd` (the scan root). Rejects with `ScannerRunError`. */
  run(command: ScannerCommand, options: ScannerRunOptions): Promise<ScannerRunResult>;
  /** The scanner's version, from its own version command (gitleaks' SARIF can't be trusted). */
  version(tool: ScannerTool, options?: ScannerVersionOptions): Promise<string>;
}

export interface ScannerVersionOptions {
  /**
   * Cancels the command: the runner kills the process (the Docker runner removes the container)
   * and rejects with `ScannerRunError` reason `cancelled`. An aborted signal starts nothing.
   */
  readonly signal?: AbortSignal | undefined;
}

export interface ScannerRunOptions extends ScannerVersionOptions {
  /** Absolute path of the directory to scan; the scanner runs with it as working directory. */
  readonly cwd: string;
}

export interface ScannerRunResult {
  readonly tool: ScannerTool;
  readonly exitCode: number;
  /** Everything the scanner wrote to stdout (its report), decoded as UTF-8. */
  readonly stdout: string;
  /** The last bytes of stderr, for diagnostics. Untrusted: redact before logging. */
  readonly stderrTail: string;
  readonly durationMs: number;
}

export const RUN_FAILURE_REASONS = [
  'spawn-failed',
  'timeout',
  'output-too-large',
  'exit-code',
  'cancelled',
] as const;
export type RunFailureReason = (typeof RUN_FAILURE_REASONS)[number];

/** A scanner that could not run to completion. The message holds no scanner output. */
export class ScannerRunError extends Error {
  readonly tool: ScannerTool;
  readonly reason: RunFailureReason;
  readonly exitCode: number | null;
  /** The end of the scanner's stderr. Untrusted: redact before logging. */
  readonly stderrTail: string;

  constructor(
    tool: ScannerTool,
    reason: RunFailureReason,
    details: { readonly exitCode?: number | null; readonly stderrTail?: string } = {},
  ) {
    const exitCode = details.exitCode ?? null;
    const explanation: Record<RunFailureReason, string> = {
      'spawn-failed': 'could not be started',
      timeout: 'timed out and was killed',
      'output-too-large': 'exceeded the output size limit and was killed',
      'exit-code': `exited with code ${String(exitCode)}`,
      cancelled: 'was cancelled',
    };
    super(`${tool} ${explanation[reason]}`);
    this.name = 'ScannerRunError';
    this.tool = tool;
    this.reason = reason;
    this.exitCode = exitCode;
    this.stderrTail = details.stderrTail ?? '';
  }
}

/** Arguments that make each scanner print its version (verified on the pinned versions). */
export const VERSION_ARGS: Readonly<Record<ScannerTool, readonly string[]>> = {
  semgrep: ['--version'],
  gitleaks: ['version'],
  'osv-scanner': ['--version'],
};

/**
 * The first `major.minor.patch` in a version command's output: `1.184.0`, `8.30.1` (gitleaks
 * prints no `v`), or `2.7.0` from `osv-scanner version: 2.7.0`. Undefined if there is none.
 */
export function parseVersion(output: string): string | undefined {
  return /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/u.exec(output)?.[1];
}
