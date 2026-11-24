import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { describe, expect, it } from 'vitest';
import {
  applyTriagePolicy,
  buildFindings,
  patchProblem,
  secretMarker,
  TriageVerdictWireSchema,
  VERDICT_LIMITS,
  type Finding,
  type FindingDraft,
  type TriageVerdictWire,
} from '../index.js';

const provenance = { runIndex: 0, resultIndex: 0, scannerVersion: '1.0.0' };
const base = { title: 'Title', message: 'Message', provenance };

function finding(draft: FindingDraft): Finding {
  const [built] = buildFindings([draft]).findings;
  if (built === undefined) throw new Error('draft did not build');
  return built;
}

const sqli = finding({
  ...base,
  tool: 'semgrep',
  category: 'sast',
  ruleId: 'codewarden.javascript.sql-injection',
  scannerSeverity: 'high',
  location: { path: 'src/server.js', startLine: 40, endLine: 40 },
});
const secret = finding({
  ...base,
  tool: 'gitleaks',
  category: 'secret',
  ruleId: 'github-pat',
  scannerSeverity: 'high',
  location: { path: 'config/creds.js', startLine: 4, endLine: 4 },
  secret: { redactedMatch: '[REDACTED:github-pat:abcdef]', fingerprint: 'abcdef' },
});
const critical = finding({
  ...base,
  tool: 'osv-scanner',
  category: 'dependency',
  ruleId: 'GHSA-aaaa-bbbb-cccc',
  scannerSeverity: 'critical',
  location: { path: 'package-lock.json', startLine: 1, endLine: 1 },
  dependency: {
    ecosystem: 'npm',
    name: 'x',
    version: '1.0.0',
    fixedVersions: ['1.0.1'],
    advisoryIds: [],
  },
});

const patchAt = (path: string, line: number): string =>
  [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${line},1 +${line},1 @@`,
    "-    db.query('SELECT * FROM users WHERE name = ' + name);",
    "+    db.query('SELECT * FROM users WHERE name = ?', [name]);",
    '',
  ].join('\n');

const wire = (overrides: Partial<TriageVerdictWire> = {}): TriageVerdictWire => ({
  verdict: 'true_positive',
  severity: 'high',
  exploitability: 'exploitable',
  confidence: 'high',
  reasoning: 'The name parameter reaches the query unescaped.',
  attackScenario: "name=' OR 1=1 -- returns every user.",
  fix: { summary: 'Use a parameterised query.', patch: patchAt('src/server.js', 40) },
  ...overrides,
});

/** Every JSON Schema object node, for structural checks. */
function* nodes(value: unknown): Generator<Record<string, unknown>> {
  if (value !== null && typeof value === 'object') {
    if (!Array.isArray(value)) yield value as Record<string, unknown>;
    for (const child of Object.values(value)) yield* nodes(child);
  }
}

describe('TriageVerdictWireSchema as a structured-output format', () => {
  const format = zodOutputFormat(TriageVerdictWireSchema);
  const schema: unknown = JSON.parse(JSON.stringify(format.schema));

  it('sends no length constraints, which structured outputs would not enforce', () => {
    const text = JSON.stringify(schema);
    for (const keyword of ['maxLength', 'minLength', 'minimum', 'maximum']) {
      expect(text).not.toContain(`"${keyword}"`);
    }
  });

  it('makes every object strict, with every property required', () => {
    const objects = [...nodes(schema)].filter((node) => node.type === 'object');
    expect(objects.length).toBeGreaterThanOrEqual(2);
    for (const node of objects) {
      expect(node.additionalProperties).toBe(false);
      const properties = Object.keys(node.properties as Record<string, unknown>);
      expect([...(node.required as string[])].sort()).toEqual(properties.sort());
    }
  });

  it('parses a valid verdict and rejects an unknown verdict kind', () => {
    expect(TriageVerdictWireSchema.parse(wire())).toEqual(wire());
    expect(TriageVerdictWireSchema.safeParse({ ...wire(), verdict: 'probably_fine' }).success).toBe(
      false,
    );
    expect(TriageVerdictWireSchema.safeParse({ ...wire(), extra: 1 }).success).toBe(false);
  });
});

describe('applyTriagePolicy: text', () => {
  it('keeps a well-formed verdict as it is', () => {
    const outcome = applyTriagePolicy(sqli, wire());
    expect(outcome).toEqual({
      verdict: {
        verdict: 'true_positive',
        severity: 'high',
        exploitability: 'exploitable',
        confidence: 'high',
        reasoning: 'The name parameter reaches the query unescaped.',
        attackScenario: "name=' OR 1=1 -- returns every user.",
        fix: { summary: 'Use a parameterised query.', patch: patchAt('src/server.js', 40) },
      },
      visibility: 'shown',
      dismissalOverridden: false,
      policyNotes: [],
    });
  });

  it('caps long text instead of rejecting a paid-for verdict', () => {
    const outcome = applyTriagePolicy(
      sqli,
      wire({
        reasoning: 'r'.repeat(5000),
        attackScenario: 'a'.repeat(5000),
        fix: { summary: 's'.repeat(900), patch: patchAt('src/server.js', 40) },
      }),
    );
    expect(outcome.verdict.reasoning).toHaveLength(VERDICT_LIMITS.reasoningLength);
    expect(outcome.verdict.attackScenario).toHaveLength(VERDICT_LIMITS.attackScenarioLength);
    expect(outcome.verdict.fix?.summary).toHaveLength(VERDICT_LIMITS.fixSummaryLength);
  });

  it('strips terminal escapes and redacts secrets the model repeats', () => {
    const token = ['gh', 'p_', 'Zq9Kx2Lm4Np6Rt8Vw3Yb5Dc7Fh1Gj0HsZq9K'].join('');
    const outcome = applyTriagePolicy(
      sqli,
      wire({ reasoning: `Uses ${token}${String.fromCharCode(27)}[2J here.` }),
    );
    expect(outcome.verdict.reasoning).toBe(`Uses ${secretMarker('github-token', token)}[2J here.`);
  });

  it('turns null and empty optional text into absent values', () => {
    expect(
      applyTriagePolicy(sqli, wire({ attackScenario: null, fix: null })).verdict,
    ).toMatchObject({
      attackScenario: undefined,
      fix: undefined,
    });
    expect(
      applyTriagePolicy(sqli, wire({ attackScenario: '  ' })).verdict.attackScenario,
    ).toBeUndefined();
  });
});

describe('applyTriagePolicy: patches', () => {
  it.each([
    ['another file', patchAt('src/other.js', 40), 'patch changes a different file'],
    [
      'lines far from the finding',
      patchAt('src/server.js', 90),
      'patch changes lines far from the finding',
    ],
    ['text that is not a diff', 'just replace the query', 'patch does not parse'],
    [
      'two files',
      `${patchAt('src/server.js', 40)}${patchAt('src/db.js', 3)}`,
      'patch changes more than one file',
    ],
    [
      'a new file',
      ['--- /dev/null', '+++ b/src/server.js', '@@ -0,0 +1 @@', '+x', ''].join('\n'),
      'patch does not modify an existing text file',
    ],
    [
      'an oversized patch',
      `${patchAt('src/server.js', 40)}${'+'.repeat(VERDICT_LIMITS.patchLength)}`,
      'patch is too long',
    ],
  ])('drops a fix whose patch touches %s', (_name, patch, reason) => {
    const outcome = applyTriagePolicy(sqli, wire({ fix: { summary: 'Fix it.', patch } }));
    expect(outcome.verdict.fix).toBeUndefined();
    expect(outcome.policyNotes).toEqual([`fix dropped: ${reason}`]);
  });

  it('accepts hunks at the edge of the ±20-line window', () => {
    expect(patchProblem(patchAt('src/server.js', 20), sqli)).toBeUndefined();
    expect(patchProblem(patchAt('src/server.js', 60), sqli)).toBeUndefined();
    expect(patchProblem(patchAt('src/server.js', 61), sqli)).toBe(
      'patch changes lines far from the finding',
    );
  });

  it('drops a fix offered for a false positive', () => {
    const outcome = applyTriagePolicy(sqli, wire({ verdict: 'false_positive' }));
    expect(outcome.verdict.fix).toBeUndefined();
    expect(outcome.policyNotes).toEqual(['fix dropped: a false positive needs no fix']);
  });
});

describe('applyTriagePolicy: findings the model cannot dismiss', () => {
  it('collapses an ordinary false positive', () => {
    const outcome = applyTriagePolicy(sqli, wire({ verdict: 'false_positive', fix: null }));
    expect(outcome).toMatchObject({ visibility: 'collapsed', dismissalOverridden: false });
  });

  it.each([
    ['a secret', secret],
    ['a scanner-critical finding', critical],
  ])('keeps %s visible when the model calls it a false positive', (_name, subject) => {
    const outcome = applyTriagePolicy(
      subject,
      wire({ verdict: 'false_positive', severity: 'info', fix: null }),
    );
    expect(outcome.visibility).toBe('shown');
    expect(outcome.dismissalOverridden).toBe(true);
    expect(outcome.verdict.verdict).toBe('false_positive');
    expect(outcome.verdict.severity).toBe(subject.scannerSeverity);
    expect(outcome.policyNotes).toEqual([
      'severity raised to the scanner severity: this finding cannot be downgraded',
      'false positive kept visible: this finding cannot be dismissed',
    ]);
  });

  it('lets the model lower the severity of ordinary findings', () => {
    expect(applyTriagePolicy(sqli, wire({ severity: 'low' })).verdict.severity).toBe('low');
  });

  it('keeps needs_human findings visible', () => {
    expect(applyTriagePolicy(sqli, wire({ verdict: 'needs_human', fix: null })).visibility).toBe(
      'shown',
    );
  });
});
