import { describe, expect, it } from 'vitest';
import {
  compareSeverity,
  isSeverityAtLeast,
  SEVERITIES,
  SEVERITY_MAPPING,
  severityFromCvssScore,
  severityFromGhsa,
  severityFromSarifLevel,
  severityFromSemgrep,
  type Severity,
} from './index.js';

describe('severity scale', () => {
  it('lists severities from most to least severe', () => {
    expect(SEVERITIES).toEqual(['critical', 'high', 'medium', 'low', 'info']);
  });

  it('sorts ascending with compareSeverity', () => {
    const shuffled: Severity[] = ['medium', 'info', 'critical', 'low', 'high'];
    expect(shuffled.sort(compareSeverity)).toEqual(['info', 'low', 'medium', 'high', 'critical']);
  });

  it('applies a --fail-on style threshold inclusively', () => {
    expect(isSeverityAtLeast('high', 'high')).toBe(true);
    expect(isSeverityAtLeast('critical', 'high')).toBe(true);
    expect(isSeverityAtLeast('medium', 'high')).toBe(false);
    expect(SEVERITIES.filter((s) => isSeverityAtLeast(s, 'info'))).toHaveLength(5);
    expect(SEVERITIES.filter((s) => isSeverityAtLeast(s, 'critical'))).toEqual(['critical']);
  });
});

describe('severity mapping: SARIF level (any SARIF producer)', () => {
  it.each([
    ['error', 'high'],
    ['warning', 'medium'],
    ['note', 'low'],
    ['none', 'info'],
  ] as const)('%s → %s', (level, expected) => {
    expect(severityFromSarifLevel(level)).toBe(expected);
  });

  it('treats a missing level as the SARIF default, warning', () => {
    expect(severityFromSarifLevel(undefined)).toBe('medium');
  });
});

describe('severity mapping: Semgrep', () => {
  it.each([
    ['CRITICAL', 'critical'],
    ['HIGH', 'high'],
    ['MEDIUM', 'medium'],
    ['LOW', 'low'],
    // Legacy labels.
    ['ERROR', 'high'],
    ['WARNING', 'medium'],
    ['INFO', 'low'],
  ] as const)('%s → %s', (label, expected) => {
    expect(severityFromSemgrep(label)).toBe(expected);
  });

  it('ignores case and surrounding whitespace', () => {
    expect(severityFromSemgrep(' error ')).toBe('high');
    expect(severityFromSemgrep('Warning')).toBe('medium');
  });

  it('returns undefined for unknown labels, including inherited object keys', () => {
    expect(severityFromSemgrep('SEVERE')).toBeUndefined();
    expect(severityFromSemgrep('')).toBeUndefined();
    expect(severityFromSemgrep('constructor')).toBeUndefined();
    expect(severityFromSemgrep('__proto__')).toBeUndefined();
    expect(severityFromSemgrep('toString')).toBeUndefined();
  });
});

describe('severity mapping: OSV-Scanner', () => {
  it.each([
    [10.0, 'critical'],
    [9.0, 'critical'],
    [8.9, 'high'],
    [7.0, 'high'],
    [6.9, 'medium'],
    [4.0, 'medium'],
    [3.9, 'low'],
    [0.1, 'low'],
    [0, 'info'],
  ] as const)('CVSS %s → %s (band edges)', (score, expected) => {
    expect(severityFromCvssScore(score)).toBe(expected);
  });

  it('rejects scores outside 0 to 10 instead of guessing', () => {
    for (const score of [-0.1, 10.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(severityFromCvssScore(score)).toBeUndefined();
    }
  });

  it.each([
    ['CRITICAL', 'critical'],
    ['HIGH', 'high'],
    ['MODERATE', 'medium'],
    ['MEDIUM', 'medium'],
    ['LOW', 'low'],
  ] as const)('GHSA %s → %s', (label, expected) => {
    expect(severityFromGhsa(label)).toBe(expected);
  });

  it('returns undefined for unknown GHSA labels', () => {
    expect(severityFromGhsa('UNKNOWN')).toBeUndefined();
    expect(severityFromGhsa('hasOwnProperty')).toBeUndefined();
  });
});

describe('severity mapping: gitleaks', () => {
  it('rates every committed secret high (gitleaks has no severity field)', () => {
    expect(SEVERITY_MAPPING.gitleaks).toBe('high');
  });
});

describe('severity mapping table', () => {
  it('only maps to severities on the scale', () => {
    const targets = [
      ...Object.values(SEVERITY_MAPPING.sarifLevel),
      ...Object.values(SEVERITY_MAPPING.semgrep),
      ...Object.values(SEVERITY_MAPPING.ghsa),
      ...SEVERITY_MAPPING.cvss.map((band) => band.severity),
      SEVERITY_MAPPING.gitleaks,
    ];
    for (const target of targets) expect(SEVERITIES).toContain(target);
  });

  it('keeps CVSS bands in descending order so the first match wins', () => {
    const minimums = SEVERITY_MAPPING.cvss.map((band) => band.minScore);
    expect(minimums).toEqual([...minimums].sort((a, b) => b - a));
  });
});
