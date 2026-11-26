import Anthropic from '@anthropic-ai/sdk';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildFindings,
  createLogger,
  triageFindings,
  type ApiMessage,
  type CreateMessage,
  type Finding,
  type TriageVerdictWire,
} from '../index.js';

const VERDICT: TriageVerdictWire = {
  verdict: 'true_positive',
  severity: 'high',
  exploitability: 'exploitable',
  confidence: 'high',
  reasoning: 'REASONING-MARKER: the parameter reaches the query.',
  attackScenario: null,
  fix: null,
};

const reply = (overrides: Partial<ApiMessage> = {}): ApiMessage => ({
  id: 'msg_1',
  model: 'claude-opus-5-5',
  stop_reason: 'end_turn',
  stop_details: null,
  content: [{ type: 'text', text: JSON.stringify(VERDICT) } as { type: string }],
  usage: {
    input_tokens: 200,
    output_tokens: 300,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 1800,
    iterations: null,
  },
  ...overrides,
});

/** Picks a response from the rule ID found in the request's finding text. */
function fakeCreate(
  byRule: Record<string, ApiMessage | Error>,
  calls: string[] = [],
): CreateMessage {
  return (params) => {
    const text = JSON.stringify(params.messages);
    const rule = Object.keys(byRule).find((id) => text.includes(id)) ?? 'default';
    calls.push(rule);
    const response = byRule[rule] ?? reply();
    return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
  };
}

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'codewarden-orchestrator-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'app.js'), 'const q = "CODE-MARKER" + input;\n');
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const findings = (...rules: string[]): Finding[] =>
  buildFindings(
    rules.map((ruleId, i) => ({
      tool: 'semgrep' as const,
      category: 'sast' as const,
      ruleId,
      title: 'Title',
      message: 'MESSAGE-MARKER from the scanner',
      scannerSeverity: 'high' as const,
      location: { path: 'src/app.js', startLine: 1, endLine: 1 },
      snippet: `s${i}`,
      provenance: { runIndex: 0, resultIndex: i, scannerVersion: '1.0.0' },
    })),
  ).findings;

const options = (create: CreateMessage, overrides: object = {}) => ({
  create,
  model: 'claude-opus-5-5',
  effort: 'high' as const,
  root,
  reviewContext: { mode: 'repository' as const, changedFiles: [] },
  maxFindings: 50,
  budgetUsd: 1,
  concurrency: 1,
  ...overrides,
});

describe('triageFindings', () => {
  it('triages every finding, applies the policy, sums the cost and keeps input order', async () => {
    const run = await triageFindings(findings('rule.a', 'rule.b'), options(fakeCreate({})));
    expect(
      run.results.map((r) => [r.finding.ruleId, r.status, r.outcome?.verdict.verdict]),
    ).toEqual([
      ['rule.a', 'triaged', 'true_positive'],
      ['rule.b', 'triaged', 'true_positive'],
    ]);
    // Each call: 200 x $4 + 300 x $20 + 1,800 x $0.20 per million tokens.
    expect(run.calls).toBe(2);
    expect(run.costUsd).toBeCloseTo(2 * (0.0008 + 0.006 + 0.00036), 12);
  });

  it('logs ids, models, tokens, cache hits, cost and latency, and never prompt, code or model text', async () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: 'debug',
      destination: { write: (line: string) => lines.push(line) },
    });
    await triageFindings(findings('rule.a'), options(fakeCreate({}), { logger }));
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(entry).toMatchObject({
      event: 'triage.call',
      outcome: 'verdict',
      servedModel: 'claude-opus-5-5',
      inputTokens: 200,
      outputTokens: 300,
      cacheReadTokens: 1800,
      cacheHitRatio: 0.9,
    });
    for (const marker of ['CODE-MARKER', 'MESSAGE-MARKER', 'REASONING-MARKER']) {
      expect(lines.join('')).not.toContain(marker);
    }
  });

  it('skips findings over the per-review limit without calling the model', async () => {
    const calls: string[] = [];
    const run = await triageFindings(
      findings('rule.a', 'rule.b', 'rule.c'),
      options(fakeCreate({}, calls), { maxFindings: 2 }),
    );
    expect(calls).toHaveLength(2);
    expect(run.results.map((r) => r.status)).toEqual(['triaged', 'triaged', 'skipped-limit']);
  });

  it('stops calling when the next call might not fit the budget', async () => {
    const run = await triageFindings(
      findings('rule.a', 'rule.b', 'rule.c'),
      options(fakeCreate({}), { budgetUsd: 0.01 }),
    );
    expect(run.results.map((r) => r.status)).toEqual([
      'triaged',
      'skipped-budget',
      'skipped-budget',
    ]);
  });

  it('turns a refusal or an unusable answer into a visible needs_human verdict', async () => {
    const create = fakeCreate({
      'rule.refused': reply({ stop_reason: 'refusal', stop_details: { category: 'cyber' } }),
      'rule.broken': reply({ content: [{ type: 'text', text: 'not json' } as { type: string }] }),
    });
    const run = await triageFindings(findings('rule.refused', 'rule.broken'), options(create));
    expect(
      run.results.map((r) => [r.status, r.outcome?.verdict.verdict, r.outcome?.visibility, r.note]),
    ).toEqual([
      ['needs-human', 'needs_human', 'shown', 'refused (cyber)'],
      ['needs-human', 'needs_human', 'shown', 'the response is not JSON'],
    ]);
  });

  it('stops calling after bad credentials, and keeps going after other API errors', async () => {
    const headers = new Headers();
    const create = fakeCreate({
      'rule.limited': new Anthropic.RateLimitError(429, undefined, 'slow down', headers),
      'rule.denied': new Anthropic.AuthenticationError(401, undefined, 'no', headers),
    });
    const run = await triageFindings(
      findings('rule.limited', 'rule.ok', 'rule.denied', 'rule.after'),
      options(create),
    );
    expect(run.results.map((r) => r.status)).toEqual([
      'needs-human',
      'triaged',
      'needs-human',
      'skipped-unavailable',
    ]);
  });

  it('runs no more calls at once than the concurrency limit', async () => {
    const total = 5;
    let inFlight = 0;
    let started = 0;
    let peak = 0;
    let held: (() => void)[] = [];
    const create: CreateMessage = async () => {
      inFlight += 1;
      started += 1;
      peak = Math.max(peak, inFlight);
      // Each call waits until the limit is reached, or no further call can start, so the peak
      // doesn't depend on machine speed (a 10 ms timer let a busy machine finish one call
      // before the next began). A pool that ignored the limit would still show a peak of 5.
      const release = new Promise<void>((resolve) => held.push(resolve));
      if (inFlight === 2 || started === total) {
        const waiting = held;
        held = [];
        for (const resolve of waiting) resolve();
      }
      await release;
      inFlight -= 1;
      return reply();
    };
    await triageFindings(findings('a', 'b', 'c', 'd', 'e'), options(create, { concurrency: 2 }));
    expect(started).toBe(total);
    expect(peak).toBe(2);
  });

  it('lets errors that are not API errors propagate', async () => {
    await expect(
      triageFindings(findings('rule.a'), options(fakeCreate({ 'rule.a': new TypeError('bug') }))),
    ).rejects.toBeInstanceOf(TypeError);
  });
});
