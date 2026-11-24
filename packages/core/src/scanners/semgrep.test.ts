import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FindingSchema,
  parseSemgrepSarif,
  ScannerConfigError,
  SEMGREP_RULES_DIR,
  semgrepCommand,
  type Finding,
} from '../index.js';

const capture = (file: string): string =>
  readFileSync(new URL(`../fixtures/scanner-output/${file}`, import.meta.url), 'utf8');
// The capture ran on Windows; its scan root was rewritten to C:/scan-root (fixture README).
const ROOT = 'C:\\scan-root';

describe('semgrepCommand', () => {
  it('builds the scan with vendored rules, stable rule IDs, no suppressions and no telemetry', () => {
    const command = semgrepCommand();
    expect(command).toEqual({
      tool: 'semgrep',
      args: [
        'scan',
        '--config',
        SEMGREP_RULES_DIR,
        '--no-rewrite-rule-ids',
        '--disable-nosem',
        '--metrics=off',
        '--disable-version-check',
        '--sarif',
        '.',
      ],
      env: { SEMGREP_SEND_METRICS: 'off', SEMGREP_ENABLE_VERSION_CHECK: '0' },
      okExitCodes: [0],
    });
  });

  it('points at the rules shipped with core', () => {
    expect(SEMGREP_RULES_DIR.replaceAll('\\', '/')).toMatch(/packages\/core\/rules\/semgrep\/$/u);
    const rules = readFileSync(
      new URL('../../rules/semgrep/javascript.yml', import.meta.url),
      'utf8',
    );
    expect(rules).toContain('id: codewarden.javascript.sql-injection');
  });

  it('honours nosemgrep comments only when asked to', () => {
    expect(semgrepCommand({ suppressions: 'honour' }).args).not.toContain('--disable-nosem');
  });

  it('accepts several absolute configs', () => {
    const args = semgrepCommand({ configs: ['/rules/a.yml', 'C:\\rules\\b.yml'] }).args;
    expect(args.slice(1, 5)).toEqual(['--config', '/rules/a.yml', '--config', 'C:\\rules\\b.yml']);
  });

  it.each([
    'p/default',
    'auto',
    'https://semgrep.dev/c/p/javascript',
    'rules/local.yml',
    'r/js.lang',
  ])('refuses %j: registry configs need the network and relative paths are ambiguous', (config) => {
    expect(() => semgrepCommand({ configs: [config] })).toThrow(ScannerConfigError);
  });

  it('refuses an empty config list', () => {
    expect(() => semgrepCommand({ configs: [] })).toThrow(ScannerConfigError);
  });
});

describe('parseSemgrepSarif on the captured fixture scan', () => {
  const output = parseSemgrepSarif(capture('semgrep.sarif'), { root: ROOT });
  const byRule = (suffix: string): Finding => {
    const finding = output.findings.find((f) => f.ruleId.endsWith(suffix));
    if (finding === undefined) throw new Error(`no finding for ${suffix}`);
    return finding;
  };

  it('turns every result into a schema-valid SAST finding', () => {
    expect(output.problems).toEqual([]);
    expect(output.executionSuccessful).toBe(true);
    expect(output.findings).toHaveLength(4);
    for (const finding of output.findings) {
      expect(FindingSchema.parse(finding)).toEqual(finding);
      expect(finding).toMatchObject({ tool: 'semgrep', category: 'sast', inDiff: false });
      expect(finding.location.path).toBe('src/server.js');
      expect(finding.provenance.scannerVersion).toBe('1.184.0');
    }
  });

  it('maps severity from the SARIF level', () => {
    expect(byRule('.sql-injection').scannerSeverity).toBe('high');
    expect(byRule('.sql-string-concatenation').scannerSeverity).toBe('low');
    // The rule says CRITICAL, but Semgrep's SARIF only carries "error" (D25).
    expect(byRule('.template-injection').scannerSeverity).toBe('high');
  });

  it('normalises CWE and OWASP tags', () => {
    expect(byRule('.sql-injection')).toMatchObject({ cwe: ['CWE-89'], owasp: ['A03:2021'] });
    expect(byRule('.command-injection').cwe).toEqual(['CWE-78']);
    expect(byRule('.template-injection').cwe).toEqual(['CWE-94']);
  });

  it('titles findings from the rule description, not "Semgrep Finding: <id>"', () => {
    expect(byRule('.sql-injection').title).toBe('Request input reaches the text of a SQL query');
    expect(byRule('.command-injection').title).toBe('Request input reaches a shell command');
  });

  it('keeps the location Semgrep reported', () => {
    expect(byRule('.sql-injection').location).toEqual({
      path: 'src/server.js',
      startLine: 20,
      endLine: 20,
      startColumn: 14,
      endColumn: 17,
    });
  });

  it('gives each finding a distinct ID, the same on every parse', () => {
    const ids = output.findings.map((f) => f.id);
    expect(new Set(ids).size).toBe(4);
    expect(
      parseSemgrepSarif(capture('semgrep.sarif'), { root: ROOT }).findings.map((f) => f.id),
    ).toEqual(ids);
  });

  it('records the version the runner observed when given one', () => {
    const pinned = parseSemgrepSarif(capture('semgrep.sarif'), {
      root: ROOT,
      scannerVersion: '1.184.0+local',
    });
    expect(pinned.findings[0]?.provenance.scannerVersion).toBe('1.184.0+local');
  });
});

describe('parseSemgrepSarif on unexpected input', () => {
  const sarif = (results: unknown[], driver = 'Semgrep OSS'): string =>
    JSON.stringify({
      version: '2.1.0',
      runs: [{ tool: { driver: { name: driver, semanticVersion: '1.184.0' } }, results }],
    });
  const result = (overrides: Record<string, unknown> = {}) => ({
    ruleId: 'codewarden.javascript.sql-injection',
    level: 'error',
    message: { text: 'Request input reaches the text of a SQL query.' },
    locations: [
      { physicalLocation: { artifactLocation: { uri: 'src/a.js' }, region: { startLine: 3 } } },
    ],
    ...overrides,
  });

  it("refuses another tool's SARIF instead of mislabelling it", () => {
    const output = parseSemgrepSarif(capture('gitleaks.sarif'), { root: ROOT });
    expect(output.findings).toEqual([]);
    expect(output.problems).toEqual(['run 0: not semgrep output, ignored']);
  });

  it('reports malformed results and rule IDs the finding model rejects, and keeps the rest', () => {
    const output = parseSemgrepSarif(
      sarif([result(), result({ level: 'fatal' }), result({ ruleId: 'bad\nrule' })]),
      { root: '/src' },
    );
    expect(output.findings).toHaveLength(1);
    expect(output.problems).toHaveLength(2);
    expect(output.problems[0]).toMatch(/^run 0, result 1: malformed result: level/u);
    expect(output.problems[1]).toMatch(/^run 0, result 2: ruleId: must be a single line/u);
  });

  it('cleans terminal escapes out of scanner messages', () => {
    const esc = String.fromCharCode(0x1b);
    const output = parseSemgrepSarif(
      sarif([result({ message: { text: `Bad ${esc}[2Jthing. More.` } })]),
      { root: '/src' },
    );
    expect(output.findings[0]?.message).toBe('Bad [2Jthing. More.');
  });

  it('falls back to the rule ID for a title when there is no description or message', () => {
    const output = parseSemgrepSarif(sarif([result({ message: { text: '' } })]), { root: '/src' });
    expect(output.findings[0]?.title).toBe('Sql injection');
  });
});
