import type { Finding, ScannerTool } from '../finding.js';

/**
 * A scanner run for a `ScannerRunner` (task 1.7) to execute in the scan root: an argument array
 * for the scanner's executable, never a shell string.
 */
export interface ScannerCommand {
  readonly tool: ScannerTool;
  readonly args: readonly string[];
  /** Variables the runner adds to its minimal environment. */
  readonly env: Readonly<Record<string, string>>;
  /** Exit codes that mean the scan ran (some scanners exit 1 when they find something). */
  readonly okExitCodes: readonly number[];
}

/** What an adapter makes of one scanner's output. */
export interface ScannerOutput {
  readonly tool: ScannerTool;
  readonly findings: readonly Finding[];
  /**
   * Results that could not become findings, as `run 0, result 3: <reason>` lines. Reasons
   * never contain values from the scanner output, so they are safe to log and report.
   */
  readonly problems: readonly string[];
  /** False when the scanner reported a failed run; undefined when it doesn't say. */
  readonly executionSuccessful: boolean | undefined;
}

/** A scanner option that would make codewarden unsafe or non-deterministic. */
export class ScannerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScannerConfigError';
  }
}

/** Scanner output that is not in the expected format at all (not a malformed record). */
export class ScannerOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScannerOutputError';
  }
}
