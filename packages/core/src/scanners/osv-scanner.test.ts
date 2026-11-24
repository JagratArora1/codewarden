import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FindingSchema,
  OSV_DEFAULT_SEVERITY,
  OSV_SCANNER_CONFIG_FILE,
  osvScannerCommand,
  parseOsvScannerJson,
  ScannerConfigError,
  ScannerOutputError,
  type Finding,
} from '../index.js';

const capture = (file: string): string =>
  readFileSync(new URL(`../fixtures/scanner-output/${file}`, import.meta.url), 'utf8');
const ROOT = 'C:\\scan-root';
const VERSION = '2.7.0';

describe('osvScannerCommand', () => {
  it('scans lockfiles recursively as JSON with an explicit config and no call analysis', () => {
    expect(osvScannerCommand()).toEqual({
      tool: 'osv-scanner',
      args: [
        'scan',
        'source',
        '--recursive',
        '--format',
        'json',
        '--config',
        OSV_SCANNER_CONFIG_FILE,
        '--no-ignore',
        '--allow-no-lockfiles',
        '--no-call-analysis=all',
        '.',
      ],
      env: {},
      okExitCodes: [0, 1],
    });
  });

  it('ships a config that ignores nothing', () => {
    const config = readFileSync(OSV_SCANNER_CONFIG_FILE, 'utf8');
    const settings = config
      .split('\n')
      .filter((line) => line.trim() !== '' && !line.startsWith('#'));
    expect(settings).toEqual([]);
  });

  it('refuses a relative config path', () => {
    expect(() => osvScannerCommand({ config: 'osv-scanner.toml' })).toThrow(ScannerConfigError);
  });

  it("lets the repository's own osv-scanner.toml apply only when asked to", () => {
    const honoured = osvScannerCommand({ suppressions: 'honour' }).args;
    expect(honoured).not.toContain('--config');
    expect(honoured).not.toContain('--no-ignore');
  });
});

describe('parseOsvScannerJson on the captured fixture scan', () => {
  const output = parseOsvScannerJson(capture('osv-scanner.json'), {
    root: ROOT,
    scannerVersion: VERSION,
  });
  const byRule = (ruleId: string): Finding => {
    const finding = output.findings.find((f) => f.ruleId === ruleId);
    if (finding === undefined) throw new Error(`no finding for ${ruleId}`);
    return finding;
  };

  it('produces one schema-valid dependency finding per advisory group', () => {
    expect(output.problems).toEqual([]);
    expect(output.findings.map((f) => f.ruleId)).toEqual([
      'GHSA-29mw-wpgm-hmr9',
      'GHSA-35jh-r3h4-6jhm',
      'GHSA-r5fr-rjxr-66jc',
      'GHSA-xxjr-mmjv-4gpg',
    ]);
    for (const finding of output.findings) {
      expect(FindingSchema.parse(finding)).toEqual(finding);
      expect(finding).toMatchObject({
        tool: 'osv-scanner',
        category: 'dependency',
        location: { path: 'package-lock.json', startLine: 1, endLine: 1 },
        provenance: { runIndex: 0, scannerVersion: VERSION },
      });
    }
  });

  it('carries the package, its fixed versions and every advisory ID', () => {
    const finding = byRule('GHSA-35jh-r3h4-6jhm');
    expect(finding.category === 'dependency' && finding.dependency).toEqual({
      ecosystem: 'npm',
      name: 'lodash',
      version: '4.17.20',
      fixedVersions: ['4.17.21'],
      advisoryIds: ['CVE-2021-23337', 'GHSA-35jh-r3h4-6jhm'],
    });
    const later = byRule('GHSA-r5fr-rjxr-66jc');
    expect(later.category === 'dependency' && later.dependency.fixedVersions).toEqual(['4.18.0']);
  });

  it('maps the group CVSS score to a severity', () => {
    expect(byRule('GHSA-29mw-wpgm-hmr9').scannerSeverity).toBe('medium'); // 5.3
    expect(byRule('GHSA-35jh-r3h4-6jhm').scannerSeverity).toBe('high'); // 7.2
    expect(byRule('GHSA-r5fr-rjxr-66jc').scannerSeverity).toBe('high'); // 8.1
    expect(byRule('GHSA-xxjr-mmjv-4gpg').scannerSeverity).toBe('medium'); // 6.9
  });

  it('takes CWE IDs from the advisory and the title from its summary', () => {
    expect(byRule('GHSA-35jh-r3h4-6jhm')).toMatchObject({
      cwe: ['CWE-77', 'CWE-94'],
      title: 'Command Injection in lodash',
    });
    expect(byRule('GHSA-29mw-wpgm-hmr9').cwe).toEqual(['CWE-400', 'CWE-1333']);
  });

  it('writes a plain message a reviewer or the triage model can act on', () => {
    expect(byRule('GHSA-35jh-r3h4-6jhm').message).toBe(
      'npm package lodash@4.17.20 is affected by GHSA-35jh-r3h4-6jhm (also known as CVE-2021-23337): Command Injection in lodash. Fixed in 4.17.21.',
    );
  });
});

describe('parseOsvScannerJson on other input', () => {
  const vuln = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    summary: `${id} summary.`,
    affected: [
      {
        package: { name: 'left-pad', ecosystem: 'npm' },
        ranges: [{ events: [{ introduced: '0' }, { fixed: '2.0.0' }] }],
      },
      {
        package: { name: 'left-pad-es', ecosystem: 'npm' },
        ranges: [{ events: [{ fixed: '9.9.9' }] }],
      },
    ],
    ...extra,
  });
  const pkg = (extra: Record<string, unknown> = {}) => ({
    package: { name: 'left-pad', version: '1.0.0', ecosystem: 'npm' },
    vulnerabilities: [vuln('GHSA-aaaa-bbbb-cccc')],
    groups: [{ ids: ['GHSA-aaaa-bbbb-cccc'], aliases: ['CVE-2026-0001'], max_severity: '9.1' }],
    ...extra,
  });
  const json = (packages: unknown[], path = '/src/app/package-lock.json') =>
    JSON.stringify({ results: [{ source: { path, type: 'lockfile' }, packages }] });
  const parse = (text: string) =>
    parseOsvScannerJson(text, { root: '/src', scannerVersion: VERSION });

  it('keeps only the fixed versions of the scanned package, not of its siblings', () => {
    const finding = parse(json([pkg()])).findings[0];
    expect(finding?.category === 'dependency' && finding.dependency.fixedVersions).toEqual([
      '2.0.0',
    ]);
    expect(finding?.location.path).toBe('app/package-lock.json');
    expect(finding?.scannerSeverity).toBe('critical');
  });

  it('reads an empty max_severity as no score, not 0.0, and falls back to the GHSA label', () => {
    const labelled = pkg({
      vulnerabilities: [
        vuln('GHSA-aaaa-bbbb-cccc', { database_specific: { severity: 'MODERATE' } }),
      ],
      groups: [{ ids: ['GHSA-aaaa-bbbb-cccc'], max_severity: '' }],
    });
    expect(parse(json([labelled])).findings[0]?.scannerSeverity).toBe('medium');
  });

  it('uses the default severity when an advisory has neither score nor label', () => {
    const bare = pkg({ groups: [{ ids: ['GHSA-aaaa-bbbb-cccc'] }] });
    expect(parse(json([bare])).findings[0]?.scannerSeverity).toBe(OSV_DEFAULT_SEVERITY);
  });

  it('treats each vulnerability as its own group when the output has no groups', () => {
    const ungrouped = pkg({
      vulnerabilities: [vuln('GHSA-1111-2222-3333'), vuln('PYSEC-2026-1')],
      groups: undefined,
    });
    expect(parse(json([ungrouped])).findings.map((f) => f.ruleId)).toEqual([
      'GHSA-1111-2222-3333',
      'PYSEC-2026-1',
    ]);
  });

  it('reports malformed packages and vulnerabilities and keeps the rest', () => {
    const output = parse(
      json([pkg(), { package: { name: 'x' } }, pkg({ vulnerabilities: [{ summary: 'no id' }] })]),
    );
    expect(output.findings).toHaveLength(2);
    expect(output.problems).toHaveLength(2);
    expect(output.problems[0]).toMatch(
      /^source 0, package 1: malformed package: package\.version/u,
    );
    expect(output.problems[1]).toMatch(/^source 0, package 2, vulnerability 0: malformed: id/u);
  });

  it('refuses a lockfile path outside the scan root, without echoing it', () => {
    const output = parse(json([pkg()], '/etc/MARKER-9e1/package-lock.json'));
    expect(output.findings).toEqual([]);
    expect(output.problems).toEqual(['source 0: path is outside the scan root']);
  });

  it('accepts a scan with nothing found', () => {
    expect(parse(JSON.stringify({ results: [] }))).toMatchObject({ findings: [], problems: [] });
    expect(parse(JSON.stringify({ results: null }))).toMatchObject({ findings: [], problems: [] });
  });

  it('throws for output that is not OSV-Scanner JSON', () => {
    expect(() => parse('not json')).toThrow(ScannerOutputError);
    expect(() => parse(capture('osv-scanner.sarif'))).toThrow(ScannerOutputError);
  });

  it('requires an absolute root', () => {
    expect(() =>
      parseOsvScannerJson('{"results":[]}', { root: 'src', scannerVersion: VERSION }),
    ).toThrow(ScannerConfigError);
  });
});
