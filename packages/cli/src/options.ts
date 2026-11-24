import { SEVERITIES, type Effort, type ScannerTool, type Severity } from '@codewarden/core';

export const OUTPUT_FORMATS = ['text', 'json', 'sarif'] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

/** `--fail-on` levels: a severity, or `never` to exit 0 whatever is found. */
export const FAIL_ON_LEVELS = [...SEVERITIES, 'never'] as const;
export type FailOn = Severity | 'never';

/** Exit codes of `codewarden scan` (documented in `--help` and the README). */
export const EXIT_CODES = {
  /** Every scanner ran and nothing reached the `--fail-on` threshold. */
  clean: 0,
  /** Every scanner ran and at least one finding reached the threshold. */
  findings: 1,
  /** Bad usage, bad configuration, or a scanner that failed (an incomplete scan is never clean). */
  error: 2,
} as const;

export interface ScanOptions {
  readonly format: OutputFormat;
  /** When false, print raw scanner findings without sending anything to Claude. */
  readonly triage: boolean;
  readonly failOn: FailOn;
  /** For diff targets: the repository the diff applies to. Default: the working directory. */
  readonly root?: string | undefined;
  readonly scanners: readonly ScannerTool[];
  /** Respect nosemgrep, gitleaks:allow and osv-scanner.toml in the scanned code. */
  readonly honourSuppressions: boolean;
  /** Triage model and effort; default from CODEWARDEN_TRIAGE_MODEL and _EFFORT. */
  readonly model?: string | undefined;
  readonly effort?: Effort | undefined;
}

export type ScanHandler = (target: string, options: ScanOptions) => Promise<number>;
