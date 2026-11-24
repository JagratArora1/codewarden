import { markInDiff, type ParsedDiff } from './diff.js';
import { FINDING_LIMITS, SCANNER_TOOLS, type Finding, type ScannerTool } from './finding.js';
import { redactText, type KnownSecret } from './redaction.js';
import { SarifError } from './sarif.js';
import { parseGitleaksSarif, gitleaksCommand } from './scanners/gitleaks.js';
import { osvScannerCommand, parseOsvScannerJson } from './scanners/osv-scanner.js';
import { ScannerRunError, type ScannerRunner } from './scanners/runner.js';
import { parseSemgrepSarif, semgrepCommand } from './scanners/semgrep.js';
import { ScannerOutputError, type ScannerCommand, type ScannerOutput } from './scanners/types.js';
import { compareSeverity } from './severity.js';
import { toPlainText, toSingleLine } from './text.js';

/**
 * The scan pipeline shared by the CLI, the MCP server and the worker (ARCHITECTURE §3, steps 2
 * to 5): run the scanners, normalise their output into findings, redact, and limit the result to
 * a diff. Triage (step 6) comes after this, in M2.
 */

export interface ScanOptions {
  /** Absolute path of the directory to scan. Scanners run with it as working directory. */
  readonly root: string;
  readonly runner: ScannerRunner;
  /** Which scanners to run. Default: all three. */
  readonly tools?: readonly ScannerTool[];
  /** When given, findings are marked `inDiff` and only those in the diff are kept. */
  readonly diff?: ParsedDiff;
  /** `ignore` (default) or `honour` in-repo suppressions (D26 to D28). */
  readonly suppressions?: 'ignore' | 'honour';
}

export interface ScannerSummary {
  readonly tool: ScannerTool;
  readonly status: 'ok' | 'failed';
  readonly version: string | undefined;
  readonly durationMs: number | undefined;
  /** Findings this scanner produced, before any diff filtering. */
  readonly findings: number;
  /** Results that could not become findings (value-free). */
  readonly problems: readonly string[];
  /** Why the scanner failed (value-free), when `status` is `failed`. */
  readonly error: string | undefined;
}

export interface ScanReport {
  /** Redacted findings, most severe first (only those in the diff, in diff mode). */
  readonly findings: readonly Finding[];
  readonly scanners: readonly ScannerSummary[];
  /** True when every requested scanner ran. An incomplete scan must never read as clean. */
  readonly complete: boolean;
  /** Problems reading the diff, in diff mode (value-free). */
  readonly diffProblems: readonly string[];
  /**
   * Raw secret values the scan found, for redacting code windows before triage. Not enumerable:
   * `JSON.stringify`, spreads and loggers never see it. Never log, store or send it.
   */
  readonly knownSecrets: readonly KnownSecret[];
}

class ScanReportResult implements ScanReport {
  readonly findings: readonly Finding[];
  readonly scanners: readonly ScannerSummary[];
  readonly complete: boolean;
  readonly diffProblems: readonly string[];
  readonly #knownSecrets: readonly KnownSecret[];

  constructor(fields: Omit<ScanReport, 'knownSecrets'>, knownSecrets: readonly KnownSecret[]) {
    this.findings = fields.findings;
    this.scanners = fields.scanners;
    this.complete = fields.complete;
    this.diffProblems = fields.diffProblems;
    this.#knownSecrets = knownSecrets;
  }

  get knownSecrets(): readonly KnownSecret[] {
    return this.#knownSecrets;
  }
}

interface ToolRun {
  readonly summary: ScannerSummary;
  readonly findings: readonly Finding[];
  readonly secrets: readonly KnownSecret[];
}

function commandFor(tool: ScannerTool, suppressions: 'ignore' | 'honour'): ScannerCommand {
  switch (tool) {
    case 'semgrep':
      return semgrepCommand({ suppressions });
    case 'gitleaks':
      return gitleaksCommand({ suppressions });
    case 'osv-scanner':
      return osvScannerCommand({ suppressions });
  }
}

function parseFor(
  tool: ScannerTool,
  stdout: string,
  root: string,
  scannerVersion: string,
): { output: ScannerOutput; secrets: readonly KnownSecret[] } {
  switch (tool) {
    case 'semgrep':
      return { output: parseSemgrepSarif(stdout, { root, scannerVersion }), secrets: [] };
    case 'gitleaks': {
      const output = parseGitleaksSarif(stdout, { root, scannerVersion });
      return { output, secrets: output.secretValues };
    }
    case 'osv-scanner':
      return { output: parseOsvScannerJson(stdout, { root, scannerVersion }), secrets: [] };
  }
}

const isExpectedFailure = (error: unknown): error is Error =>
  error instanceof ScannerRunError ||
  error instanceof SarifError ||
  error instanceof ScannerOutputError;

async function runTool(tool: ScannerTool, options: ScanOptions): Promise<ToolRun> {
  let version: string | undefined;
  try {
    version = await options.runner.version(tool);
    const result = await options.runner.run(commandFor(tool, options.suppressions ?? 'ignore'), {
      cwd: options.root,
    });
    const { output, secrets } = parseFor(tool, result.stdout, options.root, version);
    return {
      summary: {
        tool,
        status: 'ok',
        version,
        durationMs: result.durationMs,
        findings: output.findings.length,
        problems: output.problems,
        error: undefined,
      },
      findings: output.findings,
      secrets,
    };
  } catch (error) {
    // Runner and output errors carry value-free messages; anything else is a bug and propagates.
    if (!isExpectedFailure(error)) throw error;
    return {
      summary: {
        tool,
        status: 'failed',
        version,
        durationMs: undefined,
        findings: 0,
        problems: [],
        error: error.message,
      },
      findings: [],
      secrets: [],
    };
  }
}

/**
 * Remove every value a secret scanner found from a finding's text (a Semgrep message can quote
 * a secret that gitleaks caught), then re-apply the length caps, since markers can be longer
 * than the values they replace.
 */
export function redactFinding(finding: Finding, known: readonly KnownSecret[]): Finding {
  if (known.length === 0) return finding;
  return {
    ...finding,
    title: toSingleLine(redactText(finding.title, known).text, FINDING_LIMITS.titleLength),
    message: toPlainText(redactText(finding.message, known).text, FINDING_LIMITS.messageLength),
  };
}

/** Most severe first, then by file, line and rule, so output is stable. */
export function compareFindings(a: Finding, b: Finding): number {
  return (
    compareSeverity(b.scannerSeverity, a.scannerSeverity) ||
    a.location.path.localeCompare(b.location.path) ||
    a.location.startLine - b.location.startLine ||
    a.ruleId.localeCompare(b.ruleId) ||
    a.id.localeCompare(b.id)
  );
}

/** Run the scanners on `root` and return redacted, sorted findings (only the diff's, if given). */
export async function scanDirectory(options: ScanOptions): Promise<ScanReport> {
  const tools = options.tools ?? SCANNER_TOOLS;
  const runs = await Promise.all(tools.map((tool) => runTool(tool, options)));
  const known = runs.flatMap((run) => run.secrets);

  let findings = runs
    .flatMap((run) => run.findings)
    .map((finding) => redactFinding(finding, known));
  if (options.diff !== undefined) {
    findings = markInDiff(findings, options.diff).filter((finding) => finding.inDiff);
  }
  return new ScanReportResult(
    {
      findings: findings.sort(compareFindings),
      scanners: runs.map((run) => run.summary),
      complete: runs.every((run) => run.summary.status === 'ok'),
      diffProblems: options.diff?.problems ?? [],
    },
    known,
  );
}
