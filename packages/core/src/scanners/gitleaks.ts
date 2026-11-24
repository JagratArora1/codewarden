import { fileURLToPath } from 'node:url';
import type { FindingDraft } from '../finding.js';
import { secretDigest, secretMarker } from '../redaction.js';
import { readSarif, type SarifRecord } from '../sarif.js';
import { SEVERITY_MAPPING } from '../severity.js';
import { findingsFromSarif, firstSentence } from './sarif-findings.js';
import { ScannerConfigError, type ScannerCommand, type ScannerOutput } from './types.js';
import { isAbsolutePath } from './util.js';

/** codewarden's gitleaks config: the built-in rules. Always passed explicitly (D27). */
export const GITLEAKS_CONFIG_FILE = fileURLToPath(
  new URL('../../rules/gitleaks/gitleaks.toml', import.meta.url),
);

export interface GitleaksCommandOptions {
  /** Absolute path of a gitleaks config. Defaults to `GITLEAKS_CONFIG_FILE`. */
  readonly config?: string;
  /**
   * `ignore` (the default) passes `--ignore-gitleaks-allow`, so a `gitleaks:allow` comment added
   * by the code under review can't hide its own secret. A `.gitleaksignore` in the scanned
   * directory is read whatever the flags say, so PR checkouts delete it (D27).
   */
  readonly suppressions?: 'ignore' | 'honour';
}

/**
 * The gitleaks command for a scan of the working directory's files (flags verified against
 * gitleaks 8.30.1, 2026-11-24). `dir` scans files on disk; history is not reviewed. `--config`
 * is always set, because without it gitleaks loads a `.gitleaks.toml` from the scanned
 * directory. No `--redact`: the adapter needs each value once, to digest it and to hand it to
 * the redactor, and keeps it out of every finding.
 */
export function gitleaksCommand(options: GitleaksCommandOptions = {}): ScannerCommand {
  const config = options.config ?? GITLEAKS_CONFIG_FILE;
  if (!isAbsolutePath(config)) {
    throw new ScannerConfigError('gitleaks: the config must be an absolute path');
  }
  return {
    tool: 'gitleaks',
    args: [
      'dir',
      '.',
      '--config',
      config,
      '--report-format',
      'sarif',
      '--report-path',
      '-',
      '--no-banner',
      // Exit 0 when leaks are found; a non-zero exit then means gitleaks itself failed.
      '--exit-code',
      '0',
      ...((options.suppressions ?? 'ignore') === 'ignore' ? ['--ignore-gitleaks-allow'] : []),
    ],
    env: {},
    okExitCodes: [0],
  };
}

/** A raw secret value, for the redactor only. */
export interface DetectedSecret {
  readonly ruleId: string;
  readonly value: string;
}

export interface GitleaksOutput extends ScannerOutput {
  /**
   * Raw values of the secrets found, so the redactor (task 1.9) can remove them from any text
   * sent to the LLM or shown to people. Never log, store or send these. The property is not
   * enumerable: `JSON.stringify`, spreads and loggers don't see it.
   */
  readonly secretValues: readonly DetectedSecret[];
}

export interface ParseGitleaksOptions {
  /** The scan root as gitleaks saw it (`/src` in the sandbox). */
  readonly root: string;
  /**
   * The gitleaks version the runner observed. Required: gitleaks 8.30.1 writes
   * `semanticVersion: v8.0.0` into its SARIF, so the SARIF can't be trusted for provenance.
   */
  readonly scannerVersion: string;
}

class GitleaksResult implements GitleaksOutput {
  readonly tool = 'gitleaks';
  readonly findings: ScannerOutput['findings'];
  readonly problems: ScannerOutput['problems'];
  readonly executionSuccessful: ScannerOutput['executionSuccessful'];
  readonly #secretValues: readonly DetectedSecret[];

  constructor(output: ScannerOutput, secretValues: readonly DetectedSecret[]) {
    this.findings = output.findings;
    this.problems = output.problems;
    this.executionSuccessful = output.executionSuccessful;
    this.#secretValues = secretValues;
  }

  get secretValues(): readonly DetectedSecret[] {
    return this.#secretValues;
  }
}

/** The value gitleaks reported, unless the scan was run with --redact (or reported nothing). */
function rawValue(record: SarifRecord): string | undefined {
  const value = record.snippet;
  if (value === undefined || value.trim() === '' || value.includes('REDACTED')) return undefined;
  return value;
}

function toDraft(
  record: SarifRecord,
  raw: string | undefined,
  scannerVersion: string,
): FindingDraft {
  const { location, ruleId } = record;
  const marker = raw === undefined ? `[REDACTED:${ruleId}]` : secretMarker(ruleId, raw);
  // Without the value (a --redact scan), the secret is identified by where it is instead.
  const fingerprint = secretDigest(
    raw ?? JSON.stringify(['location', ruleId, location.path, location.startLine]),
  );
  const scrub = (text: string): string => (raw === undefined ? text : text.replaceAll(raw, marker));
  const title = scrub(firstSentence(record.rule?.shortDescription ?? ''));
  return {
    tool: 'gitleaks',
    category: 'secret',
    ruleId,
    title: title || `Possible secret (${ruleId})`,
    message: scrub(record.message),
    scannerSeverity: SEVERITY_MAPPING.gitleaks,
    // Lines only: gitleaks 8.30.1 reports startColumn one higher than the secret's column.
    location: { path: location.path, startLine: location.startLine, endLine: location.endLine },
    cwe: ['CWE-798'],
    secret: { redactedMatch: marker, fingerprint },
    provenance: {
      sarifRunIndex: record.runIndex,
      sarifResultIndex: record.resultIndex,
      scannerVersion,
    },
  };
}

/**
 * Turn gitleaks' SARIF output into secret findings that hold only a redacted marker and a
 * digest. Raw values go to the non-enumerable `secretValues`. Throws `SarifError` only for
 * non-SARIF input.
 */
export function parseGitleaksSarif(text: string, options: ParseGitleaksOptions): GitleaksOutput {
  const values = new Map<string, DetectedSecret>();
  const output = findingsFromSarif(readSarif(text, { root: options.root }), {
    tool: 'gitleaks',
    driverName: /^gitleaks$/iu,
    toDraft: (record) => {
      const raw = rawValue(record);
      if (raw !== undefined)
        values.set(JSON.stringify([record.ruleId, raw]), { ruleId: record.ruleId, value: raw });
      return toDraft(record, raw, options.scannerVersion);
    },
  });
  return new GitleaksResult(output, [...values.values()]);
}
