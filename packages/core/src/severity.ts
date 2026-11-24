import type { Result } from 'sarif';
import { z } from 'zod';

/**
 * The one severity scale used across codewarden: scanner severities, triage verdicts and the
 * CLI's `--fail-on` threshold. Ordered from most to least severe.
 */
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const SeveritySchema = z.enum(SEVERITIES);

export type SarifLevel = NonNullable<Result['level']>;

/**
 * SARIF 2.1.0: a `fail` result with no `level` of its own and none in its rule's
 * `defaultConfiguration` is a warning. The SARIF reader (task 1.2) resolves the rule default and
 * the result `kind` before falling back to this.
 */
export const DEFAULT_SARIF_LEVEL: SarifLevel = 'warning';

const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

/** Sort comparator: negative when `a` is less severe than `b`, so `.sort(compareSeverity)` is ascending. */
export function compareSeverity(a: Severity, b: Severity): number {
  return SEVERITY_RANK[a] - SEVERITY_RANK[b];
}

/** True when `severity` is at or above `threshold` (for example `--fail-on high`). */
export function isSeverityAtLeast(severity: Severity, threshold: Severity): boolean {
  return compareSeverity(severity, threshold) >= 0;
}

/**
 * Severity mapping table: how each scanner's own severity becomes a codewarden severity.
 * Every adapter maps through this table, never through its own constants.
 *
 * - `sarifLevel`: SARIF `result.level`, the fallback when a scanner gives nothing richer.
 * - `semgrep`: rule severities. `ERROR`/`WARNING`/`INFO` are Semgrep's legacy labels, which
 *   Semgrep treats as HIGH/MEDIUM/LOW. Verify in task 1.4 against Semgrep 1.184.0, including
 *   whether its SARIF output carries the rule severity at all or only the SARIF level.
 * - `ghsa`: GitHub Advisory Database labels as they appear in OSV records
 *   (`database_specific.severity`). GitHub calls the middle level MODERATE. Verify in task 1.6.
 * - `cvss`: the CVSS v3.x / v4.0 qualitative rating bands (FIRST): 9.0+ critical, 7.0+ high,
 *   4.0+ medium, above 0 low, 0 none. Checked from the top down.
 * - `gitleaks`: gitleaks has no severity of its own. A committed credential is treated as high;
 *   secret findings also can never be dismissed by triage (ARCHITECTURE §4.2).
 */
export const SEVERITY_MAPPING = {
  sarifLevel: { error: 'high', warning: 'medium', note: 'low', none: 'info' },
  semgrep: {
    CRITICAL: 'critical',
    HIGH: 'high',
    ERROR: 'high',
    MEDIUM: 'medium',
    WARNING: 'medium',
    LOW: 'low',
    INFO: 'low',
  },
  ghsa: { CRITICAL: 'critical', HIGH: 'high', MODERATE: 'medium', MEDIUM: 'medium', LOW: 'low' },
  cvss: [
    { minScore: 9.0, severity: 'critical' },
    { minScore: 7.0, severity: 'high' },
    { minScore: 4.0, severity: 'medium' },
    { minScore: Number.MIN_VALUE, severity: 'low' },
    { minScore: 0, severity: 'info' },
  ],
  gitleaks: 'high',
} as const satisfies {
  sarifLevel: Record<SarifLevel, Severity>;
  semgrep: Record<string, Severity>;
  ghsa: Record<string, Severity>;
  cvss: readonly { minScore: number; severity: Severity }[];
  gitleaks: Severity;
};

/**
 * Look a scanner label up in a mapping table. Labels are untrusted text, so only the table's own
 * keys match: `constructor` or `__proto__` must not resolve to an inherited property.
 */
function lookupLabel(
  table: Readonly<Record<string, Severity>>,
  label: string,
): Severity | undefined {
  const key = label.trim().toUpperCase();
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export function severityFromSarifLevel(level: SarifLevel | undefined): Severity {
  return SEVERITY_MAPPING.sarifLevel[level ?? DEFAULT_SARIF_LEVEL];
}

/** Case-insensitive. Unknown labels give `undefined` so the adapter picks its fallback explicitly. */
export function severityFromSemgrep(label: string): Severity | undefined {
  return lookupLabel(SEVERITY_MAPPING.semgrep, label);
}

/** Case-insensitive. Unknown labels give `undefined`. */
export function severityFromGhsa(label: string): Severity | undefined {
  return lookupLabel(SEVERITY_MAPPING.ghsa, label);
}

/** A CVSS base score (0.0 to 10.0). Anything else (NaN, negative, above 10) gives `undefined`. */
export function severityFromCvssScore(score: number): Severity | undefined {
  if (!Number.isFinite(score) || score < 0 || score > 10) return undefined;
  return SEVERITY_MAPPING.cvss.find((band) => score >= band.minScore)?.severity;
}
