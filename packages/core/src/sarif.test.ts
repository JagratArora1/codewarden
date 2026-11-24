import type * as Sarif from 'sarif';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import {
  readSarif,
  SarifError,
  SarifLogSchema,
  type SarifReadResult,
  type SarifRecord,
  type SarifResultSchema,
  type SarifRuleSchema,
} from './index.js';

const ROOT = '/src';

const RULE = {
  id: 'js.sqli',
  name: 'sql-injection',
  shortDescription: { text: 'SQL injection' },
  fullDescription: { text: 'User input reaches a SQL query.' },
  helpUri: 'https://example.test/rules/js.sqli',
  defaultConfiguration: { level: 'error' },
  properties: {
    tags: ['CWE-89: SQL Injection', 'OWASP-A03:2021 - Injection', 42],
    precision: 'high',
  },
};

type Json = Record<string, unknown>;

const loc = (uri: string | undefined, region?: Json, artifact: Json = {}): Json => ({
  physicalLocation: {
    artifactLocation: { ...(uri === undefined ? {} : { uri }), ...artifact },
    ...(region === undefined ? {} : { region }),
  },
});

const result = (overrides: Json = {}): Json => ({
  ruleId: 'js.sqli',
  message: { text: 'Untrusted input in a SQL query' },
  locations: [
    loc('lib/db.js', {
      startLine: 3,
      endLine: 3,
      startColumn: 5,
      endColumn: 40,
      snippet: { text: 'db.query(sql)' },
    }),
  ],
  ...overrides,
});

const run = (results: unknown, extra: Json = {}): Json => ({
  tool: { driver: { name: 'Semgrep OSS', semanticVersion: '1.184.0', rules: [RULE] } },
  results,
  ...extra,
});

const sarif = (runs: unknown[]): string =>
  JSON.stringify({
    version: '2.1.0',
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    runs,
  });

const read = (runs: unknown[], root = ROOT): SarifReadResult => readSarif(sarif(runs), { root });

function only(output: SarifReadResult): SarifRecord {
  expect(output.skipped).toEqual([]);
  const [record, ...rest] = output.records;
  expect(rest).toEqual([]);
  if (record === undefined) throw new Error('expected one record');
  return record;
}

const recordFor = (overrides: Json, root = ROOT, runExtra: Json = {}): SarifRecord =>
  only(read([run([result(overrides)], runExtra)], root));

/** Read one result at `uri` and return its path, or the skip reason. */
function pathOf(uri: string | undefined, root = ROOT, runExtra: Json = {}, artifact: Json = {}) {
  const output = read(
    [run([result({ locations: [loc(uri, { startLine: 1 }, artifact)] })], runExtra)],
    root,
  );
  return output.records[0]?.location.path ?? { skipped: output.skipped[0]?.reason };
}

describe('readSarif: a well-formed log', () => {
  it('resolves rule, level, message, location, snippet and tool', () => {
    const record = recordFor({});
    expect(record).toMatchObject({
      runIndex: 0,
      resultIndex: 0,
      toolName: 'Semgrep OSS',
      toolVersion: '1.184.0',
      ruleId: 'js.sqli',
      level: 'error',
      message: 'Untrusted input in a SQL query',
      location: {
        path: 'lib/db.js',
        startLine: 3,
        endLine: 3,
        startColumn: 5,
        endColumn: 40,
        wholeFile: false,
      },
      snippet: 'db.query(sql)',
    });
    expect(record.rule).toMatchObject({
      id: 'js.sqli',
      name: 'sql-injection',
      shortDescription: 'SQL injection',
      defaultLevel: 'error',
      tags: ['CWE-89: SQL Injection', 'OWASP-A03:2021 - Injection'],
      properties: { precision: 'high' },
    });
  });

  it('resolves the level from the result, then the rule default, then warning', () => {
    expect(recordFor({ level: 'note' }).level).toBe('note');
    expect(recordFor({}).level).toBe('error');
    const noDefault = { ...RULE, defaultConfiguration: undefined };
    const output = read([
      { tool: { driver: { name: 'x', rules: [noDefault] } }, results: [result()] },
    ]);
    expect(only(output).level).toBe('warning');
  });

  it('counts results that are not failures without turning them into records', () => {
    const output = read([
      run([
        result({ kind: 'pass' }),
        result({ kind: 'informational' }),
        result({ kind: 'fail' }),
        result(),
      ]),
    ]);
    expect(output.notFailures).toBe(2);
    expect(output.records).toHaveLength(2);
  });

  it('finds the rule by ruleIndex or rule reference when ruleId is absent', () => {
    expect(recordFor({ ruleId: undefined, ruleIndex: 0 }).rule?.id).toBe('js.sqli');
    expect(recordFor({ ruleId: undefined, rule: { index: 0 } }).ruleId).toBe('js.sqli');
    expect(recordFor({ ruleId: undefined, rule: { id: 'js.sqli' } }).rule?.name).toBe(
      'sql-injection',
    );
  });

  it('keeps a result whose rule is not in the driver, without rule metadata', () => {
    const record = recordFor({ ruleId: 'not.declared' });
    expect(record.ruleId).toBe('not.declared');
    expect(record.rule).toBeUndefined();
    expect(record.level).toBe('warning');
  });

  it('builds the message from a rule message string with arguments', () => {
    const rule = {
      ...RULE,
      messageStrings: { default: { text: 'Taint from {0} to {1} {{sink}}' } },
    };
    const output = read([
      {
        tool: { driver: { name: 'x', rules: [rule] } },
        results: [result({ message: { id: 'default', arguments: ['req.query'] } })],
      },
    ]);
    expect(only(output).message).toBe('Taint from req.query to {1} {sink}');
  });

  it('falls back to the rule short description when the message has no text', () => {
    expect(recordFor({ message: { id: 'missing' } }).message).toBe('SQL injection');
  });

  it('summarises each run', () => {
    const output = read([
      run([result()], { invocations: [{ executionSuccessful: true }] }),
      {
        tool: { driver: { name: 'gitleaks', version: 'v8.30.1' } },
        invocations: [{ executionSuccessful: false }],
      },
      { tool: { driver: { name: 'osv-scanner' } }, results: null },
    ]);
    expect(output.runs).toEqual([
      {
        runIndex: 0,
        toolName: 'Semgrep OSS',
        toolVersion: '1.184.0',
        executionSuccessful: true,
        resultCount: 1,
        malformedRules: 0,
      },
      {
        runIndex: 1,
        toolName: 'gitleaks',
        toolVersion: 'v8.30.1',
        executionSuccessful: false,
        resultCount: undefined,
        malformedRules: 0,
      },
      {
        runIndex: 2,
        toolName: 'osv-scanner',
        toolVersion: 'unknown',
        executionSuccessful: undefined,
        resultCount: undefined,
        malformedRules: 0,
      },
    ]);
  });

  it('cleans tool names and versions, which reach logs and reports', () => {
    const output = read([
      { tool: { driver: { name: `evil\u001b[2J\nname`, version: '1.0\r\n' } }, results: [] },
    ]);
    expect(output.runs[0]).toMatchObject({ toolName: 'evil[2J name', toolVersion: '1.0' });
  });

  it('accepts a UTF-8 byte order mark', () => {
    const output = readSarif(`\uFEFF${sarif([run([result()])])}`, { root: ROOT });
    expect(output.records).toHaveLength(1);
  });
});

describe('readSarif: paths', () => {
  it.each([
    ['lib/a.js', 'lib/a.js'],
    ['./lib/a.js', 'lib/a.js'],
    ['lib/../src2/a.js', 'src2/a.js'],
    ['lib/my%20file.js', 'lib/my file.js'],
    ['lib/100%.js', 'lib/100%.js'],
    ['file:///src/lib/a.js', 'lib/a.js'],
    ['file://localhost/src/lib/a.js', 'lib/a.js'],
    ['/src/lib/a.js', 'lib/a.js'],
    ['lib\\a.js', 'lib\\a.js'],
  ])('POSIX root: %j → %j', (uri, expected) => {
    expect(pathOf(uri)).toBe(expected);
  });

  it.each([
    ['../etc/passwd', 'path is outside the scan root'],
    ['%2e%2e/etc/passwd', 'path is outside the scan root'],
    ['file:///etc/passwd', 'path is outside the scan root'],
    ['/srcfoo/a.js', 'path is outside the scan root'],
    ['file://attacker.example/src/a.js', 'file URI names a remote host'],
    ['https://attacker.example/a.js', 'URI scheme is not file'],
    ['lib/a%00b.js', 'path is not a file path inside the scan root'],
    ['.', 'path is not a file path inside the scan root'],
    ['/src', 'path is outside the scan root'],
  ])('POSIX root refuses %j', (uri, reason) => {
    expect(pathOf(uri)).toEqual({ skipped: reason });
  });

  it.each([
    ['file:///C:/Users/dev/repo/src/a.js', 'src/a.js'],
    ['file:///c:/users/DEV/repo/src/a.js', 'src/a.js'],
    ['C:\\Users\\dev\\repo\\src\\a.js', 'src/a.js'],
    ['src\\a.js', 'src/a.js'],
  ])('Windows root: %j → %j', (uri, expected) => {
    expect(pathOf(uri, 'C:\\Users\\dev\\repo')).toBe(expected);
  });

  it('refuses a Windows path on another drive', () => {
    expect(pathOf('file:///D:/Users/dev/repo/a.js', 'C:\\Users\\dev\\repo')).toEqual({
      skipped: 'path is outside the scan root',
    });
  });

  it('resolves uriBaseId through originalUriBaseIds, including chains', () => {
    const bases = {
      originalUriBaseIds: {
        REPO: { uri: 'file:///src/' },
        LIB: { uri: 'lib/', uriBaseId: 'REPO' },
      },
    };
    expect(pathOf('a.js', ROOT, bases, { uriBaseId: 'REPO' })).toBe('a.js');
    expect(pathOf('a.js', ROOT, bases, { uriBaseId: 'LIB' })).toBe('lib/a.js');
  });

  it('treats an undeclared base such as %SRCROOT% as the scan root', () => {
    expect(pathOf('lib/a.js', ROOT, {}, { uriBaseId: '%SRCROOT%' })).toBe('lib/a.js');
    // Inherited object keys are not declarations.
    expect(pathOf('lib/a.js', ROOT, { originalUriBaseIds: {} }, { uriBaseId: 'constructor' })).toBe(
      'lib/a.js',
    );
  });

  it('refuses a circular uriBaseId chain', () => {
    const bases = {
      originalUriBaseIds: { A: { uri: 'x/', uriBaseId: 'B' }, B: { uri: 'y/', uriBaseId: 'A' } },
    };
    expect(pathOf('a.js', ROOT, bases, { uriBaseId: 'A' })).toEqual({
      skipped: 'uriBaseId chain is too deep or circular',
    });
  });

  it('follows an artifact index when the location has no URI', () => {
    const artifacts = { artifacts: [{ location: { uri: 'lib/indexed.js' } }] };
    expect(pathOf(undefined, ROOT, artifacts, { index: 0 })).toBe('lib/indexed.js');
    expect(pathOf(undefined, ROOT, artifacts, { index: 5 })).toEqual({
      skipped: 'file location has no URI',
    });
  });

  it('requires an absolute root', () => {
    expect(() => readSarif(sarif([]), { root: 'relative/dir' })).toThrow(SarifError);
  });
});

describe('readSarif: regions', () => {
  const regionRecord = (region: Json | undefined) =>
    recordFor({ locations: [loc('a.js', region)] });

  it('treats a missing region as the whole file', () => {
    expect(regionRecord(undefined).location).toMatchObject({
      startLine: 1,
      endLine: 1,
      wholeFile: true,
    });
  });

  it('defaults the end line to the start line', () => {
    expect(regionRecord({ startLine: 7 }).location).toMatchObject({ startLine: 7, endLine: 7 });
  });

  it('keeps the finding but drops columns when the scanner reports an end before the start', () => {
    expect(
      regionRecord({ startLine: 9, endLine: 4, startColumn: 3, endColumn: 8 }).location,
    ).toMatchObject({
      startLine: 9,
      endLine: 9,
      startColumn: undefined,
      endColumn: undefined,
    });
    expect(
      regionRecord({ startLine: 9, startColumn: 8, endColumn: 3 }).location.startColumn,
    ).toBeUndefined();
  });

  it('keeps reversed columns across several lines', () => {
    expect(
      regionRecord({ startLine: 2, endLine: 5, startColumn: 9, endColumn: 1 }).location,
    ).toMatchObject({
      startColumn: 9,
      endColumn: 1,
    });
  });
});

describe('readSarif: malformed input', () => {
  it.each([
    ['not JSON', '{"version": "2.1.0", "runs": ['],
    ['the wrong version', JSON.stringify({ version: '2.0.0', runs: [] })],
    ['no runs', JSON.stringify({ version: '2.1.0' })],
    ['a JSON array', '[]'],
  ])('throws SarifError for %s', (_name, text) => {
    expect(() => readSarif(text, { root: ROOT })).toThrow(SarifError);
  });

  it('skips a malformed run and still reads the others', () => {
    const output = read([{ tool: { driver: {} }, results: [result()] }, run([result()])]);
    expect(output.records.map((r) => r.runIndex)).toEqual([1]);
    expect(output.skipped).toHaveLength(1);
    expect(output.skipped[0]).toMatchObject({ runIndex: 0, resultIndex: undefined });
    expect(output.skipped[0]?.reason).toMatch(/^malformed run: tool\.driver\.name/u);
  });

  it('skips and counts malformed results, keeping the valid ones in order', () => {
    const output = read([
      run([
        result(),
        result({ message: undefined }),
        result({ level: 'fatal' }),
        result({ locations: 'lib/a.js' }),
        result({ locations: [loc('lib/a.js', { startLine: 0 })] }),
        'not an object',
        result({ ruleId: undefined }),
        result({ locations: [] }),
        result(),
      ]),
    ]);
    expect(output.records.map((r) => r.resultIndex)).toEqual([0, 8]);
    expect(output.skipped.map((s) => s.resultIndex)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(output.skipped[5]?.reason).toBe('result names no rule');
    expect(output.skipped[6]?.reason).toBe('result has no file location');
  });

  it('never puts input values in skip reasons', () => {
    const marker = 'MARKER-41c9';
    const output = read([
      run([
        result({ level: marker }),
        result({ locations: [loc(`../${marker}.js`)] }),
        result({ kind: marker }),
      ]),
    ]);
    expect(output.skipped).toHaveLength(3);
    expect(JSON.stringify(output.skipped)).not.toContain(marker);
  });

  it('counts malformed rules but keeps results that point at them', () => {
    const output = read([
      {
        tool: { driver: { name: 'x', rules: [{ id: '' }, RULE] } },
        results: [result({ ruleId: 'js.sqli' })],
      },
    ]);
    expect(output.runs[0]?.malformedRules).toBe(1);
    expect(only(output).rule?.id).toBe('js.sqli');
  });

  it('stops reading at maxResults and counts the rest', () => {
    const output = readSarif(sarif([run([result(), result()]), run([result(), result()])]), {
      root: ROOT,
      maxResults: 3,
    });
    expect(output.records).toHaveLength(3);
    expect(output.truncated).toBe(1);
  });

  it('does not let __proto__ keys replace prototypes in property bags', () => {
    const text = sarif([run([result()])]).replace(
      '"precision":"high"',
      '"__proto__":{"polluted":true}',
    );
    const record = only(readSarif(text, { root: ROOT }));
    expect(Object.getPrototypeOf(record.rule?.properties)).toBe(Object.prototype);
    expect(({} as Json).polluted).toBeUndefined();
  });

  it('does not resolve message strings through inherited keys', () => {
    expect(recordFor({ message: { id: 'constructor' } }).message).toBe('SQL injection');
  });
});

describe('SARIF schemas', () => {
  it('are a subset of the @types/sarif types', () => {
    expectTypeOf<z.output<typeof SarifLogSchema>>().toExtend<Sarif.Log>();
    expectTypeOf<z.output<typeof SarifResultSchema>>().toExtend<Sarif.Result>();
    expectTypeOf<z.output<typeof SarifRuleSchema>>().toExtend<Sarif.ReportingDescriptor>();
  });

  it('validate a minimal log and reject one without a driver name', () => {
    const minimal = {
      version: '2.1.0',
      runs: [{ tool: { driver: { name: 'codewarden' } }, results: [] }],
    };
    expect(SarifLogSchema.safeParse(minimal).success).toBe(true);
    const broken = { version: '2.1.0', runs: [{ tool: { driver: {} } }] };
    expect(SarifLogSchema.safeParse(broken).success).toBe(false);
  });
});
