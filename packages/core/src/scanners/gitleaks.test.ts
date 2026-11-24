import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FindingSchema,
  GITLEAKS_CONFIG_FILE,
  gitleaksCommand,
  parseGitleaksSarif,
  ScannerConfigError,
  secretDigest,
  secretMarker,
} from '../index.js';
import { fixtureSecret, withFixtureSecret } from '../test-support/fixture-secret.js';

const capture = (file: string): string =>
  readFileSync(new URL(`../fixtures/scanner-output/${file}`, import.meta.url), 'utf8');
const ROOT = 'C:\\scan-root';
const VERSION = '8.30.1';

describe('gitleaksCommand', () => {
  it('scans files with an explicit config, ignoring gitleaks:allow comments', () => {
    expect(gitleaksCommand()).toEqual({
      tool: 'gitleaks',
      args: [
        'dir',
        '.',
        '--config',
        GITLEAKS_CONFIG_FILE,
        '--report-format',
        'sarif',
        '--report-path',
        '-',
        '--no-banner',
        '--exit-code',
        '0',
        '--ignore-gitleaks-allow',
      ],
      env: {},
      okExitCodes: [0],
    });
  });

  it('never redacts in gitleaks itself (the adapter needs each value once)', () => {
    expect(gitleaksCommand().args).not.toContain('--redact');
  });

  it('ships a config that extends the built-in rules', () => {
    const config = readFileSync(GITLEAKS_CONFIG_FILE, 'utf8');
    expect(config).toMatch(/\[extend\]\s+useDefault = true/u);
  });

  it('honours gitleaks:allow only when asked to', () => {
    expect(gitleaksCommand({ suppressions: 'honour' }).args).not.toContain(
      '--ignore-gitleaks-allow',
    );
  });

  it('refuses a relative config path', () => {
    expect(() => gitleaksCommand({ config: '.gitleaks.toml' })).toThrow(ScannerConfigError);
  });
});

describe('parseGitleaksSarif on the captured fixture scan', () => {
  const token = fixtureSecret();
  const output = parseGitleaksSarif(withFixtureSecret(capture('gitleaks.sarif')), {
    root: ROOT,
    scannerVersion: VERSION,
  });
  const [finding] = output.findings;

  it('produces one schema-valid secret finding', () => {
    expect(output.problems).toEqual([]);
    expect(output.findings).toHaveLength(1);
    if (finding === undefined) throw new Error('expected a finding');
    expect(FindingSchema.parse(finding)).toEqual(finding);
    expect(finding).toMatchObject({
      tool: 'gitleaks',
      category: 'secret',
      ruleId: 'github-pat',
      scannerSeverity: 'high',
      cwe: ['CWE-798'],
      location: { path: 'config/credentials.local.js', startLine: 4, endLine: 4 },
      provenance: { scannerVersion: VERSION },
    });
  });

  it('drops columns, which gitleaks reports one too high', () => {
    expect(finding?.location).not.toHaveProperty('startColumn');
    expect(finding?.location.startColumn).toBeUndefined();
  });

  it('keeps only a redacted marker and a digest of the secret', () => {
    expect(finding?.category === 'secret' && finding.secret).toEqual({
      redactedMatch: secretMarker('github-pat', token),
      fingerprint: secretDigest(token),
    });
    expect(secretMarker('github-pat', token)).toMatch(/^\[REDACTED:github-pat:[0-9a-f]{6}\]$/u);
  });

  it('never lets the raw token reach a finding, a problem, or any serialised form of the output', () => {
    expect(JSON.stringify(output.findings)).not.toContain(token);
    expect(JSON.stringify(output.problems)).not.toContain(token);
    expect(JSON.stringify(output)).not.toContain(token);
    expect(JSON.stringify({ ...output })).not.toContain(token);
    expect(Object.keys(output)).not.toContain('secretValues');
  });

  it('hands the raw value to the redactor through secretValues', () => {
    expect(output.secretValues).toEqual([{ ruleId: 'github-pat', value: token }]);
  });
});

describe('parseGitleaksSarif on other input', () => {
  const token = fixtureSecret();
  const sarif = (results: unknown[]): string =>
    JSON.stringify({
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: { name: 'gitleaks', semanticVersion: 'v8.0.0', rules: [{ id: 'github-pat' }] },
          },
          results,
        },
      ],
    });
  const result = (
    line: number,
    value: string,
    message = 'github-pat has detected secret for file a.js.',
  ) => ({
    ruleId: 'github-pat',
    message: { text: message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: 'src/a.js' },
          region: {
            startLine: line,
            startColumn: 9,
            endLine: line,
            endColumn: 49,
            snippet: { text: value },
          },
        },
      },
    ],
  });
  const parse = (text: string) =>
    parseGitleaksSarif(text, { root: '/src', scannerVersion: VERSION });

  it('keeps a secret ID when the line moves, and tells different secrets apart', () => {
    const at3 = parse(sarif([result(3, token)])).findings[0]?.id;
    const at30 = parse(sarif([result(30, token)])).findings[0]?.id;
    const other = parse(sarif([result(3, `${token.slice(0, -1)}X`)])).findings[0]?.id;
    expect(at3).toBe(at30);
    expect(other).not.toBe(at3);
  });

  it('scrubs the value out of messages too', () => {
    const output = parse(sarif([result(3, token, `found ${token} in a.js`)]));
    expect(output.findings[0]?.message).toBe(`found ${secretMarker('github-pat', token)} in a.js`);
  });

  it('falls back to a location digest for output that gitleaks already redacted', () => {
    const output = parseGitleaksSarif(capture('gitleaks-redacted.sarif'), {
      root: ROOT,
      scannerVersion: VERSION,
    });
    expect(output.findings).toHaveLength(1);
    const finding = output.findings[0];
    expect(finding?.category === 'secret' && finding.secret.redactedMatch).toBe(
      '[REDACTED:github-pat]',
    );
    expect(output.secretValues).toEqual([]);
  });

  it('lists each distinct value once for the redactor', () => {
    const output = parse(sarif([result(3, token), result(9, token)]));
    expect(output.findings).toHaveLength(2);
    expect(output.secretValues).toHaveLength(1);
  });

  it("refuses another tool's SARIF", () => {
    const output = parseGitleaksSarif(capture('semgrep.sarif'), {
      root: ROOT,
      scannerVersion: VERSION,
    });
    expect(output.findings).toEqual([]);
    expect(output.problems).toEqual(['run 0: not gitleaks output, ignored']);
  });
});

describe('secret markers', () => {
  it('use a 6-character digest that is not a plain sha256 prefix of the value', () => {
    const digest = secretDigest('hunter2');
    expect(digest).toMatch(/^[0-9a-f]{6}$/u);
    expect(digest).toBe(secretDigest('hunter2'));
    expect(digest).not.toBe(createHash('sha256').update('hunter2').digest('hex').slice(0, 6));
  });
});
