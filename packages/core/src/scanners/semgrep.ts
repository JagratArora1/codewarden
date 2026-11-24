import { fileURLToPath } from 'node:url';
import type { FindingDraft } from '../finding.js';
import { readSarif, type SarifRecord } from '../sarif.js';
import { severityFromSarifLevel } from '../severity.js';
import { findingsFromSarif, firstSentence } from './sarif-findings.js';
import { ScannerConfigError, type ScannerCommand, type ScannerOutput } from './types.js';

/** codewarden's own Semgrep rules (MIT), vendored so scans need no network (D25). */
export const SEMGREP_RULES_DIR = fileURLToPath(new URL('../../rules/semgrep/', import.meta.url));

/** Semgrep must never send metrics or check for updates, from the sandbox or anywhere else. */
export const SEMGREP_ENV: Readonly<Record<string, string>> = {
  SEMGREP_SEND_METRICS: 'off',
  SEMGREP_ENABLE_VERSION_CHECK: '0',
};

export interface SemgrepCommandOptions {
  /** Absolute paths of rule files or directories. Defaults to `SEMGREP_RULES_DIR`. */
  readonly configs?: readonly string[];
  /**
   * `ignore` (the default) passes `--disable-nosem`, so a `nosemgrep` comment added by the code
   * under review can't hide its own finding (D26). `honour` is for scanning your own repository.
   */
  readonly suppressions?: 'ignore' | 'honour';
}

const isAbsolutePath = (path: string): boolean =>
  path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path);

/**
 * The Semgrep command for a scan of the working directory (flags verified against Semgrep
 * 1.184.0's help, 2026-11-24). Registry configs (`p/...`, `auto`, URLs) are refused: they need
 * the network, and `auto` sends the project's URL to Semgrep.
 */
export function semgrepCommand(options: SemgrepCommandOptions = {}): ScannerCommand {
  const configs = options.configs ?? [SEMGREP_RULES_DIR];
  if (configs.length === 0)
    throw new ScannerConfigError('semgrep: at least one config is required');
  for (const config of configs) {
    if (!isAbsolutePath(config)) {
      throw new ScannerConfigError('semgrep: configs must be absolute paths to local rule files');
    }
  }
  return {
    tool: 'semgrep',
    args: [
      'scan',
      ...configs.flatMap((config) => ['--config', config]),
      // Keep rule IDs as written: by default Semgrep prefixes them with the config's directory.
      '--no-rewrite-rule-ids',
      ...((options.suppressions ?? 'ignore') === 'ignore' ? ['--disable-nosem'] : []),
      '--metrics=off',
      '--disable-version-check',
      '--sarif',
      '.',
    ],
    env: SEMGREP_ENV,
    // Semgrep exits 0 when it ran, findings or not (we never pass --error).
    okExitCodes: [0],
  };
}

export interface ParseSemgrepOptions {
  /** The scan root as Semgrep saw it (`/src` in the sandbox). */
  readonly root: string;
  /** The version the runner observed; defaults to the version in the SARIF. */
  readonly scannerVersion?: string;
}

/** Rule IDs read best as titles without their namespace: `a.b.sql-injection` → `Sql injection`. */
function titleFromRuleId(ruleId: string): string {
  const last = ruleId.split('.').at(-1) ?? ruleId;
  const words = last.replace(/[-_]+/gu, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function toDraft(record: SarifRecord, scannerVersion: string | undefined): FindingDraft {
  // Semgrep's shortDescription is "Semgrep Finding: <id>", so the title comes from the rule's
  // description (or the message), falling back to the rule ID.
  const description = record.rule?.fullDescription ?? record.message;
  const tags = record.rule?.tags ?? [];
  const { location } = record;
  return {
    tool: 'semgrep',
    category: 'sast',
    ruleId: record.ruleId,
    title: firstSentence(description) || titleFromRuleId(record.ruleId),
    message: record.message,
    // Semgrep's SARIF carries only the level, not the rule's own severity label (D25).
    scannerSeverity: severityFromSarifLevel(record.level),
    location: {
      path: location.path,
      startLine: location.startLine,
      endLine: location.endLine,
      startColumn: location.startColumn,
      endColumn: location.endColumn,
    },
    // Tags hold "CWE-89: ...", "OWASP-A03:2021 - Injection", "HIGH CONFIDENCE", "security":
    // the finding builder keeps the ones it recognises.
    cwe: tags,
    owasp: tags,
    snippet: record.snippet,
    provenance: {
      sarifRunIndex: record.runIndex,
      sarifResultIndex: record.resultIndex,
      scannerVersion: scannerVersion ?? record.toolVersion,
    },
  };
}

/** Turn Semgrep's SARIF output into findings. Throws `SarifError` only for non-SARIF input. */
export function parseSemgrepSarif(text: string, options: ParseSemgrepOptions): ScannerOutput {
  return findingsFromSarif(readSarif(text, { root: options.root }), {
    tool: 'semgrep',
    driverName: /^semgrep\b/iu,
    toDraft: (record) => toDraft(record, options.scannerVersion),
  });
}
