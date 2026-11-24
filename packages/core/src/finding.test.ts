import { describe, expect, it } from 'vitest';
import {
  buildFindings,
  computeFingerprint,
  FINDING_ID_PATTERN,
  FINDING_LIMITS,
  FindingSchema,
  isSafeRelativePath,
  normaliseSnippet,
  parseCweId,
  parseOwaspId,
  type Finding,
  type FindingDraft,
} from './index.js';

type SastDraft = Extract<FindingDraft, { category: 'sast' }>;
type SecretDraft = Extract<FindingDraft, { category: 'secret' }>;
type DependencyDraft = Extract<FindingDraft, { category: 'dependency' }>;

const provenance = { sarifRunIndex: 0, sarifResultIndex: 0, scannerVersion: '1.184.0' };

function sastDraft(overrides: Partial<SastDraft> = {}): SastDraft {
  return {
    tool: 'semgrep',
    category: 'sast',
    ruleId: 'javascript.express.security.sqli',
    title: 'SQL injection',
    message: 'User input flows into a SQL query.',
    scannerSeverity: 'high',
    location: { path: 'src/db.js', startLine: 10, endLine: 10, startColumn: 5, endColumn: 60 },
    cwe: [
      "CWE-89: Improper Neutralization of Special Elements used in an SQL Command ('SQL Injection')",
    ],
    owasp: ['A03:2021 - Injection', 'A01:2017 - Injection'],
    provenance,
    snippet: "db.query('SELECT * FROM users WHERE id = ' + req.query.id)",
    ...overrides,
  };
}

function secretDraft(overrides: Partial<SecretDraft> = {}): SecretDraft {
  return {
    tool: 'gitleaks',
    category: 'secret',
    ruleId: 'generic-api-key',
    title: 'Generic API key',
    message: 'Detected a generic API key.',
    scannerSeverity: 'high',
    location: { path: 'config/settings.js', startLine: 3, endLine: 3 },
    secret: {
      redactedMatch: 'api_key = "[REDACTED:generic-api-key:a1b2c3]"',
      fingerprint: 'a1b2c3',
    },
    provenance: { ...provenance, scannerVersion: '8.30.1' },
    ...overrides,
  };
}

function dependencyDraft(overrides: Partial<DependencyDraft> = {}): DependencyDraft {
  return {
    tool: 'osv-scanner',
    category: 'dependency',
    ruleId: 'GHSA-aaaa-bbbb-cccc',
    title: 'Prototype pollution in example-lib',
    message: 'example-lib before 4.17.21 is vulnerable to prototype pollution.',
    scannerSeverity: 'critical',
    location: { path: 'package-lock.json', startLine: 120, endLine: 120 },
    dependency: {
      ecosystem: 'npm',
      name: 'example-lib',
      version: '4.17.20',
      fixedVersions: ['4.17.21', '4.17.21'],
      advisoryIds: ['GHSA-aaaa-bbbb-cccc', 'CVE-2020-0001'],
    },
    provenance: { ...provenance, scannerVersion: '2.7.0' },
    ...overrides,
  };
}

function buildOne(draft: FindingDraft): Finding {
  const { findings, rejected } = buildFindings([draft]);
  expect(rejected).toEqual([]);
  const [finding] = findings;
  if (finding === undefined) throw new Error('expected one finding');
  return finding;
}

const idOf = (draft: FindingDraft): string => buildOne(draft).id;
const at = (startLine: number) => ({ path: 'src/db.js', startLine, endLine: startLine });

describe('buildFindings: SAST findings', () => {
  it('builds a schema-valid finding with a 32-hex ID and normalised tags', () => {
    const finding = buildOne(sastDraft());
    expect(finding.id).toMatch(FINDING_ID_PATTERN);
    expect(finding.cwe).toEqual(['CWE-89']);
    expect(finding.owasp).toEqual(['A01:2017', 'A03:2021']);
    expect(finding.inDiff).toBe(false);
    expect(FindingSchema.parse(finding)).toEqual(finding);
  });

  it('never stores the matched snippet', () => {
    const finding = buildOne(sastDraft());
    expect(finding).not.toHaveProperty('snippet');
    expect(JSON.stringify(finding)).not.toContain('req.query.id');
  });

  it('keeps the ID when the code moves to other lines', () => {
    expect(idOf(sastDraft({ location: at(10) }))).toBe(idOf(sastDraft({ location: at(250) })));
  });

  it('keeps the ID across re-indentation, reflow and line-ending changes', () => {
    const original = idOf(sastDraft({ snippet: 'db.query(sql + id)' }));
    for (const variant of [
      '    db.query(sql + id)',
      'db.query(sql\r\n  + id)',
      'db.query(sql\t+\nid)\n',
    ]) {
      expect(idOf(sastDraft({ snippet: variant }))).toBe(original);
    }
  });

  it('changes the ID when the rule, path or matched code changes', () => {
    const ids = new Set([
      idOf(sastDraft()),
      idOf(sastDraft({ ruleId: 'javascript.express.security.xss' })),
      idOf(sastDraft({ location: { ...at(10), path: 'src/other.js' } })),
      idOf(sastDraft({ snippet: 'db.query(safeSql, [req.query.id])' })),
    ]);
    expect(ids.size).toBe(4);
  });

  it('gives repeated identical code distinct IDs numbered by position, not input order', () => {
    const first = sastDraft({ location: at(10) });
    const second = sastDraft({ location: at(20) });
    const forward = buildFindings([first, second]).findings.map((f) => f.id);
    const backward = buildFindings([second, first]).findings.map((f) => f.id);
    expect(forward[0]).not.toBe(forward[1]);
    expect(backward).toEqual([forward[1], forward[0]]);
  });

  it('keeps the first copy’s ID when a second copy is added below it', () => {
    const alone = idOf(sastDraft({ location: at(10) }));
    const { findings } = buildFindings([
      sastDraft({ location: at(10) }),
      sastDraft({ location: at(40) }),
    ]);
    expect(findings[0]?.id).toBe(alone);
  });

  it('falls back to position-only numbering when the scanner gives no snippet', () => {
    const { snippet: _omitted, ...withoutSnippet } = sastDraft();
    const { findings } = buildFindings([
      { ...withoutSnippet, location: at(5) },
      { ...withoutSnippet, location: at(9) },
    ]);
    expect(new Set(findings.map((f) => f.id)).size).toBe(2);
  });
});

describe('buildFindings: secret findings', () => {
  it('derives the ID from the secret digest, so moving the line keeps it', () => {
    const moved = secretDraft({
      location: { path: 'config/settings.js', startLine: 30, endLine: 30 },
    });
    expect(idOf(secretDraft())).toBe(idOf(moved));
    expect(idOf(secretDraft())).toBe(
      computeFingerprint({
        tool: 'gitleaks',
        ruleId: 'generic-api-key',
        path: 'config/settings.js',
        content: 'a1b2c3',
        occurrence: 0,
      }),
    );
  });

  it('gives different secrets on the same rule and file different IDs', () => {
    const other = secretDraft({
      secret: { redactedMatch: '[REDACTED:generic-api-key:d4e5f6]', fingerprint: 'd4e5f6' },
    });
    expect(idOf(secretDraft())).not.toBe(idOf(other));
  });

  it('ignores code text smuggled onto a secret draft: it reaches neither the ID nor the output', () => {
    // Assembled at runtime so secret scanners stay quiet; shaped like a GitHub token.
    const fakeToken = ['gh', 'p_', 'Zq9'.repeat(12)].join('');
    const smuggled = { ...secretDraft(), snippet: `token = "${fakeToken}"` };
    const finding = buildOne(smuggled);
    expect(finding.id).toBe(idOf(secretDraft()));
    expect(JSON.stringify(finding)).not.toContain(fakeToken);
  });

  it('only accepts snippets on SAST drafts at the type level', () => {
    // @ts-expect-error secret drafts have no snippet: secret text must never feed an ID
    const draft: SecretDraft = { ...secretDraft(), snippet: 'x' };
    expect(draft.category).toBe('secret');
  });
});

describe('buildFindings: dependency findings', () => {
  it('derives the ID from the package identity and advisory, not the lockfile line', () => {
    const moved = dependencyDraft({
      location: { path: 'package-lock.json', startLine: 999, endLine: 999 },
    });
    expect(idOf(dependencyDraft())).toBe(idOf(moved));
    const bumped = dependencyDraft({
      dependency: { ...dependencyDraft().dependency, version: '4.17.19' },
    });
    expect(idOf(dependencyDraft())).not.toBe(idOf(bumped));
    expect(idOf(dependencyDraft())).not.toBe(
      idOf(dependencyDraft({ ruleId: 'GHSA-dddd-eeee-ffff' })),
    );
  });

  it('dedupes and sorts fixed versions and advisory IDs', () => {
    const finding = buildOne(dependencyDraft());
    if (finding.category !== 'dependency') throw new Error('expected a dependency finding');
    expect(finding.dependency.fixedVersions).toEqual(['4.17.21']);
    expect(finding.dependency.advisoryIds).toEqual(['CVE-2020-0001', 'GHSA-aaaa-bbbb-cccc']);
  });
});

describe('buildFindings: untrusted text', () => {
  it('strips terminal escapes and bidi controls, and flattens the title to one line', () => {
    const esc = String.fromCharCode(0x1b);
    const rlo = String.fromCharCode(0x202e);
    const finding = buildOne(
      sastDraft({
        title: `SQL\ninjection ${esc}[31mhere${esc}[0m`,
        message: `Line one\r\nLine two ${rlo}txt.exe${String.fromCharCode(0)}`,
      }),
    );
    expect(finding.title).toBe('SQL injection [31mhere[0m');
    expect(finding.message).toBe('Line one\nLine two txt.exe');
  });

  it('truncates long text to the caps instead of rejecting the finding', () => {
    const finding = buildOne(sastDraft({ title: 'T'.repeat(1000), message: 'M'.repeat(50_000) }));
    expect(finding.title).toHaveLength(FINDING_LIMITS.titleLength);
    expect(finding.title.endsWith('…')).toBe(true);
    expect(finding.message).toHaveLength(FINDING_LIMITS.messageLength);
  });

  it('never cuts a surrogate pair in half', () => {
    const emoji = '\u{1F512}';
    const finding = buildOne(
      sastDraft({ title: `${'a'.repeat(FINDING_LIMITS.titleLength - 2)}${emoji}${emoji}` }),
    );
    expect(finding.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(finding.title.length).toBeLessThanOrEqual(FINDING_LIMITS.titleLength);
  });

  it('falls back to the rule ID when the title is empty after cleaning', () => {
    expect(buildOne(sastDraft({ title: ' \n\t ' })).title).toBe('javascript.express.security.sqli');
  });

  it('drops unrecognised CWE and OWASP tags but keeps the finding', () => {
    const finding = buildOne(
      sastDraft({
        cwe: ['CWE-79', 'not a cwe', 'cwe-079', 'CWE-0'],
        owasp: ['Injection', 'A3:2017'],
      }),
    );
    expect(finding.cwe).toEqual(['CWE-79']);
    expect(finding.owasp).toEqual(['A03:2017']);
  });
});

describe('buildFindings: rejected drafts', () => {
  it('skips an invalid draft without stopping the run or taking an occurrence number', () => {
    const bad = sastDraft({ location: { path: '../outside.js', startLine: 1, endLine: 1 } });
    const first = sastDraft({ location: at(10) });
    const second = sastDraft({ location: at(20) });
    const withBad = buildFindings([first, bad, second]);
    expect(withBad.rejected.map((r) => r.index)).toEqual([1]);
    const withoutBad = buildFindings([first, second]);
    expect(withBad.findings.map((f) => f.id)).toEqual(withoutBad.findings.map((f) => f.id));
  });

  it('reports field paths and reasons, never the offending values', () => {
    const marker = 'MARKER-7f3a';
    const { rejected } = buildFindings([
      sastDraft({
        ruleId: `bad\n${marker}`,
        location: { path: `/abs/${marker}`, startLine: 1, endLine: 1 },
      }),
    ]);
    const issues = rejected[0]?.issues.join('\n') ?? '';
    expect(issues).toMatch(/ruleId/);
    expect(issues).toMatch(/location\.path/);
    expect(issues).not.toContain(marker);
  });

  it.each([
    ['end before start', { path: 'a.js', startLine: 5, endLine: 4 }],
    ['line zero', { path: 'a.js', startLine: 0, endLine: 1 }],
    ['fractional line', { path: 'a.js', startLine: 1.5, endLine: 2 }],
    [
      'same-line columns reversed',
      { path: 'a.js', startLine: 3, endLine: 3, startColumn: 9, endColumn: 2 },
    ],
  ])('rejects impossible locations: %s', (_name, location) => {
    expect(buildFindings([sastDraft({ location })]).rejected).toHaveLength(1);
  });

  it('accepts reversed columns when the region spans several lines', () => {
    buildOne(
      sastDraft({
        location: { path: 'a.js', startLine: 3, endLine: 4, startColumn: 9, endColumn: 2 },
      }),
    );
  });
});

describe('FindingSchema', () => {
  const sast = () => buildOne(sastDraft());

  it('round-trips through JSON, as eval dataset files will store findings', () => {
    for (const finding of [sast(), buildOne(secretDraft()), buildOne(dependencyDraft())]) {
      const reparsed: unknown = JSON.parse(JSON.stringify(finding));
      expect(FindingSchema.parse(reparsed)).toEqual(finding);
    }
  });

  it('requires the category-specific field and forbids the others', () => {
    const secretFinding = buildOne(secretDraft());
    if (secretFinding.category !== 'secret') throw new Error('expected a secret finding');
    const { secret: _secret, ...secretWithoutInfo } = secretFinding;
    expect(FindingSchema.safeParse(secretWithoutInfo).success).toBe(false);
    const dependency = buildOne(dependencyDraft());
    if (dependency.category !== 'dependency') throw new Error('expected a dependency finding');
    expect(FindingSchema.safeParse({ ...sast(), dependency: dependency.dependency }).success).toBe(
      false,
    );
  });

  it('only allows the tools that can report each category', () => {
    expect(FindingSchema.safeParse({ ...sast(), tool: 'gitleaks' }).success).toBe(false);
    expect(
      FindingSchema.safeParse({ ...buildOne(secretDraft()), tool: 'osv-scanner' }).success,
    ).toBe(false);
    expect(FindingSchema.safeParse({ ...buildOne(secretDraft()), tool: 'semgrep' }).success).toBe(
      true,
    );
  });

  it('rejects unknown keys, malformed IDs and non-canonical tags', () => {
    expect(FindingSchema.safeParse({ ...sast(), extra: true }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...sast(), id: 'ABC' }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...sast(), cwe: ['CWE-89: SQL Injection'] }).success).toBe(
      false,
    );
    expect(FindingSchema.safeParse({ ...sast(), owasp: ['A3:2021'] }).success).toBe(false);
  });

  it('rejects a secret fingerprint that is not a hex digest prefix', () => {
    const finding = buildOne(secretDraft());
    const secret = { redactedMatch: '[REDACTED]', fingerprint: 'not-hex!' };
    expect(FindingSchema.safeParse({ ...finding, secret }).success).toBe(false);
  });
});

describe('isSafeRelativePath', () => {
  it.each([
    'src/app.js',
    '.github/workflows/ci.yml',
    'dir with spaces/file.js',
    'a/..b/c..',
    'src/file\\name.js',
    // Odd but real file names stay accepted, or a repo could hide findings by naming files oddly.
    `odd${String.fromCharCode(0x202e)}name.js`,
    'line\nbreak.js',
  ])('accepts %j', (path) => {
    expect(isSafeRelativePath(path)).toBe(true);
  });

  it.each([
    '',
    '/etc/passwd',
    '\\\\server\\share\\x',
    'C:/Windows/x',
    'c:relative',
    '../x',
    'a/../../x',
    'a\\..\\..\\x',
    './a',
    'a//b',
    'a/',
    `a/b${String.fromCharCode(0)}c`,
    'x'.repeat(FINDING_LIMITS.pathLength + 1),
  ])('rejects %j', (path) => {
    expect(isSafeRelativePath(path)).toBe(false);
  });
});

describe('computeFingerprint', () => {
  const base = {
    tool: 'semgrep',
    ruleId: 'js.sqli',
    path: 'src/db.js',
    content: 'db.query(sql)',
    occurrence: 0,
  } as const;

  it('matches the pinned known answer, so the scheme cannot change by accident', () => {
    // Changing this value changes every finding ID and invalidates eval recordings: bump
    // FINGERPRINT_SCHEME and say so in DECISIONS.md instead.
    expect(computeFingerprint(base)).toBe('ff607e665d24b3df0ec2b776b783f32b');
  });

  it('encodes its inputs unambiguously', () => {
    const a = computeFingerprint({ ...base, ruleId: 'a:b', path: 'c' });
    const b = computeFingerprint({ ...base, ruleId: 'a', path: 'b:c' });
    expect(a).not.toBe(b);
  });

  it('changes with the occurrence number', () => {
    expect(computeFingerprint(base)).not.toBe(computeFingerprint({ ...base, occurrence: 1 }));
  });
});

describe('normaliseSnippet', () => {
  it('collapses whitespace runs, trims, and applies NFC', () => {
    expect(normaliseSnippet('  a\t\tb\r\n   c  ')).toBe('a b c');
    expect(normaliseSnippet('cafe\u0301')).toBe(normaliseSnippet('caf\u00e9'));
    expect(normaliseSnippet('\uFEFFx = 1')).toBe('x = 1');
  });
});

describe('tag parsing', () => {
  it.each([
    ['CWE-89', 'CWE-89'],
    ['cwe-089', 'CWE-89'],
    [
      "CWE-78: Improper Neutralization of Special Elements used in an OS Command ('OS Command Injection')",
      'CWE-78',
    ],
    ['CWE 1333', 'CWE-1333'],
    ['CWE-0', undefined],
    ['CWE-89abc', undefined],
    ['XSS', undefined],
  ])('parseCweId(%j) → %j', (tag, expected) => {
    expect(parseCweId(tag)).toBe(expected);
  });

  it.each([
    ['A03:2021 - Injection', 'A03:2021'],
    ['A1:2017-Injection', 'A01:2017'],
    ['OWASP-A03:2021 - Injection', 'A03:2021'],
    ['owasp a05:2021', 'A05:2021'],
    ['a10:2025', 'A10:2025'],
    ['A0:2021', undefined],
    ['API1:2023', undefined],
    ['Injection', undefined],
  ])('parseOwaspId(%j) → %j', (tag, expected) => {
    expect(parseOwaspId(tag)).toBe(expected);
  });
});
