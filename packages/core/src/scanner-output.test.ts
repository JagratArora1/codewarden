import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readSarif, SarifError } from './index.js';
import {
  FIXTURE_SECRET_PLACEHOLDER,
  fixtureSecret,
  withFixtureSecret,
} from './test-support/fixture-secret.js';

// Real scanner output captured from src/fixtures/vulnerable-app by `npm run fixtures:capture`
// (see src/fixtures/scanner-output/README.md). The capture ran on Windows with the scan root
// rewritten to C:/scan-root, so it is read here with that root.
const OUTPUT_DIR = fileURLToPath(new URL('./fixtures/scanner-output/', import.meta.url));
const ROOT = 'C:\\scan-root';
const load = (file: string): string => readFileSync(join(OUTPUT_DIR, file), 'utf8');

describe('captured Semgrep output', () => {
  const output = readSarif(load('semgrep.sarif'), { root: ROOT });

  it('reads every result, with paths relative to the scan root', () => {
    expect(output.skipped).toEqual([]);
    expect(output.runs).toMatchObject([
      {
        toolName: 'Semgrep OSS',
        toolVersion: '1.184.0',
        executionSuccessful: true,
        resultCount: 4,
      },
    ]);
    expect(
      output.records.map((r) => [r.ruleId, r.location.path, r.location.startLine, r.level]),
    ).toEqual([
      ['codewarden.javascript.sql-injection', 'src/server.js', 20, 'error'],
      ['codewarden.javascript.sql-string-concatenation', 'src/server.js', 26, 'note'],
      ['codewarden.javascript.command-injection', 'src/server.js', 39, 'error'],
      ['codewarden.javascript.template-injection', 'src/server.js', 46, 'error'],
    ]);
  });

  it('carries the matched line as the snippet and CWE/OWASP tags on the rule', () => {
    const [first] = output.records;
    expect(first?.snippet).toContain('db.query(sql');
    expect(first?.rule?.tags).toContain(
      "CWE-89: Improper Neutralization of Special Elements used in an SQL Command ('SQL Injection')",
    );
    expect(first?.rule?.tags).toContain('OWASP-A03:2021 - Injection');
  });

  it('keeps a backslash literal when the root is POSIX (Semgrep wrote Windows paths)', () => {
    const posix = readSarif(load('semgrep.sarif'), { root: '/scan-root' });
    expect(posix.records[0]?.location.path).toBe('src\\server.js');
  });
});

describe('captured gitleaks output', () => {
  it('reads the planted secret only after the test puts it back', () => {
    const output = readSarif(withFixtureSecret(load('gitleaks.sarif')), { root: ROOT });
    expect(output.skipped).toEqual([]);
    expect(output.records).toHaveLength(1);
    expect(output.records[0]).toMatchObject({
      ruleId: 'github-pat',
      level: 'warning',
      location: { path: 'config/credentials.local.js', startLine: 4 },
      snippet: fixtureSecret(),
    });
  });

  it('reports a hard-coded SARIF version, not the binary version (use the runner for provenance)', () => {
    const output = readSarif(load('gitleaks.sarif'), { root: ROOT });
    expect(output.runs[0]?.toolVersion).toBe('v8.0.0');
  });

  it('replaces the secret with REDACTED when run with --redact', () => {
    const output = readSarif(load('gitleaks-redacted.sarif'), { root: ROOT });
    expect(output.records[0]?.snippet).toBe('REDACTED');
  });
});

describe('captured OSV-Scanner output', () => {
  it('reads one whole-file result per advisory on the lockfile', () => {
    const output = readSarif(load('osv-scanner.sarif'), { root: ROOT });
    expect(output.skipped).toEqual([]);
    expect(output.runs[0]).toMatchObject({ toolName: 'osv-scanner', toolVersion: '2.7.0' });
    // OSV-Scanner names rules by CVE and lists the GHSA ID as an alias (as of 2026-11-24).
    expect(output.records.map((r) => r.ruleId)).toEqual([
      'CVE-2020-28500',
      'CVE-2021-23337',
      'CVE-2026-4800',
      'CVE-2025-13465',
    ]);
    for (const record of output.records) {
      expect(record.rule?.properties).toHaveProperty('security-severity');
      expect(record.location).toMatchObject({ path: 'package-lock.json', wholeFile: true });
      expect(record.message).toContain('lodash@4.17.20');
    }
  });

  it('refuses the JSON format as SARIF (the JSON adapter reads it in task 1.6)', () => {
    expect(() => readSarif(load('osv-scanner.json'), { root: ROOT })).toThrow(SarifError);
  });
});

describe('committed scanner output', () => {
  const files = readdirSync(OUTPUT_DIR).filter((file) => file !== 'README.md');

  it('never contains the planted token', () => {
    for (const file of files) expect(load(file)).not.toContain(fixtureSecret());
  });

  it('marks where the token was with the placeholder', () => {
    expect(load('gitleaks.sarif')).toContain(FIXTURE_SECRET_PLACEHOLDER);
  });

  it('contains no absolute path from the capturing machine', () => {
    for (const file of files) expect(load(file)).not.toMatch(/[A-Za-z]:[\\/]+Users[\\/]/u);
  });
});
