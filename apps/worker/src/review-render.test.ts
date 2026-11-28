import { describe, expect, it } from 'vitest';
import { FindingSchema, lifetimeBudgetNotice } from '@codewarden/core';
import {
  commentLine,
  findingMarker,
  findingMetaMarker,
  markedFindings,
  parseFindingMeta,
  renderCheckOutput,
  renderFindingComment,
  renderReviewBody,
  reviewMarker,
} from './review-render.js';

const finding = FindingSchema.parse({
  id: 'a'.repeat(32),
  category: 'sast',
  tool: 'semgrep',
  ruleId: 'rule`with`ticks',
  title: 'Title with ![image](https://x.example/p.png)',
  message: 'Line one.\nSee #12 and <script>alert(1)</script>.',
  scannerSeverity: 'medium',
  location: { path: 'src/a_b.js', startLine: 5, endLine: 9 },
  cwe: [],
  owasp: [],
  inDiff: true,
  provenance: { runIndex: 0, resultIndex: 0, scannerVersion: '1' },
});

describe('commentLine', () => {
  it('picks the first line of the finding that the PR added', () => {
    expect(
      commentLine(finding, [
        { start: 1, end: 4 },
        { start: 7, end: 20 },
      ]),
    ).toBe(7);
    expect(commentLine(finding, [{ start: 1, end: 4 }])).toBeUndefined();
    expect(commentLine(finding, [])).toBeUndefined();
  });
});

describe('markers', () => {
  it('round-trips finding markers and keeps workflow IDs inert in a review marker', () => {
    const body = `x ${findingMarker('a'.repeat(32))} y ${findingMarker('b'.repeat(32))}`;
    expect(markedFindings(body)).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
    expect(markedFindings('<!-- codewarden:finding:not-hex -->')).toEqual([]);
    // Workflow IDs hold letters, digits and colons only; anything else is dropped.
    expect(reviewMarker('review:1:2:abc --> <b>')).toBe(
      '<!-- codewarden:review:review:1:2:abcb -->',
    );
  });
});

describe('renderFindingComment', () => {
  it('makes scanner text inert: no images, scripts or issue references', () => {
    const body = renderFindingComment(
      { finding, verdict: undefined, note: undefined },
      'no-credentials',
    );
    expect(body).not.toContain('![');
    expect(body).not.toContain('https://');
    expect(body).not.toContain('<script>');
    expect(body).not.toMatch(/(^|\s)#12/u);
    expect(
      body.endsWith(
        findingMarker(finding.id) +
          findingMetaMarker({ tool: finding.tool, ruleId: finding.ruleId, model: undefined }),
      ),
    ).toBe(true);
  });

  it('shows the verdict and a fenced fix when triage ran', () => {
    const body = renderFindingComment(
      {
        finding,
        note: undefined,
        verdict: {
          verdict: 'true_positive',
          severity: 'high',
          exploitability: 'exploitable',
          confidence: 'medium',
          reasoning: 'User input reaches the query.',
          attackScenario: undefined,
          fix: { summary: 'Use parameters.', patch: '-a\n+b\n```' },
        },
      },
      'run',
    );
    expect(body).toContain('**codewarden · high ·');
    expect(body).toContain('**Triage:** true positive, exploitable, medium confidence.');
    expect(body).toContain('````diff');
  });
});

describe('daily budget', () => {
  it("says when today's triage budget is spent", () => {
    const body = renderFindingComment(
      { finding, verdict: undefined, note: undefined },
      'daily-budget',
    );
    expect(body).toContain("today's triage budget for this installation is spent");
  });
});

describe('renderCheckOutput', () => {
  it('summarises by severity and explains an incomplete scan', () => {
    const output = renderCheckOutput({
      conclusion: 'neutral',
      scan: {
        reportId: 'report.json',
        findingCount: 1,
        complete: false,
        failedScanners: ['semgrep'],
      },
      shown: [{ finding, verdict: undefined, note: undefined }],
      collapsed: 2,
      triage: 'no-credentials',
      costUsd: 0,
    });
    expect(output.title).toBe('Incomplete scan');
    expect(output.summary).toContain('Findings: 1 medium.');
    expect(output.summary).toContain('Likely false positives (not commented): 2.');
    expect(output.summary).toContain('Some scanners failed (semgrep)');
  });
});

describe('finding meta markers (task 7.1)', () => {
  it('round-trips the tool, rule and model, and cannot be closed early', () => {
    const meta = { tool: 'osv-scanner', ruleId: 'GHSA-1 --> <b>x</b>', model: 'claude-opus-5-5' };
    const marker = findingMetaMarker(meta);
    expect(marker.indexOf('-->')).toBe(marker.length - 3);
    expect(parseFindingMeta(`text ${marker}`)).toEqual(meta);
    expect(parseFindingMeta(findingMetaMarker({ ...meta, model: undefined }))).toEqual({
      ...meta,
      model: undefined,
    });
    expect(parseFindingMeta('no marker')).toBeUndefined();
    expect(parseFindingMeta('<!-- codewarden:meta:semgrep:%E0%A4%A:- -->')).toBeUndefined();
  });
});

describe('the lifetime-budget notice (D77)', () => {
  const status = { provider: 'openai' as const, limitUsd: 1, firstExhaustion: false };
  const used = lifetimeBudgetNotice({ ...status, spentUsd: 1, remainingUsd: 0, exhausted: true });
  const near = lifetimeBudgetNotice({
    ...status,
    spentUsd: 0.9,
    remainingUsd: 0.1,
    exhausted: false,
  });

  it('opens the review body and the check-run summary when the budget is used up', () => {
    const body = renderReviewBody({
      workflowId: 'review:1',
      inline: [],
      listed: [{ finding, verdict: undefined, note: 'the lifetime triage budget is used up' }],
      collapsed: 0,
      triage: 'run',
      budgetNotice: used?.text,
    });
    expect(body.split('\n')[0]).toBe(
      "**codewarden's OpenAI triage budget (US$1 lifetime) is used up; findings below are unreviewed scanner output.**",
    );
    const output = renderCheckOutput({
      conclusion: 'success',
      scan: { reportId: 'report.json', findingCount: 1, complete: true, failedScanners: [] },
      shown: [{ finding, verdict: undefined, note: undefined }],
      collapsed: 0,
      triage: 'run',
      costUsd: 0.0123,
      budgetNotice: used?.text,
      reviewer: 'OpenAI',
    });
    expect(output.summary.split('\n')[0]).toBe(`**${used?.text ?? ''}**`);
    expect(output.summary).toContain('OpenAI triage: on, $0.0123 at API list prices.');
  });

  it('warns with the amount left from 80% spent, and says nothing new for Claude', () => {
    expect(near?.text).toBe(
      "codewarden's OpenAI triage budget (US$1 lifetime) is 90% spent: US$0.10 left.",
    );
    const output = renderCheckOutput({
      conclusion: 'success',
      scan: { reportId: 'report.json', findingCount: 0, complete: true, failedScanners: [] },
      shown: [],
      collapsed: 0,
      triage: 'run',
      costUsd: 0,
      budgetNotice: near?.text,
    });
    expect(output.summary.split('\n')[0]).toBe(`**${near?.text ?? ''}**`);
    const claude = renderCheckOutput({
      conclusion: 'success',
      scan: { reportId: 'report.json', findingCount: 0, complete: true, failedScanners: [] },
      shown: [],
      collapsed: 0,
      triage: 'run',
      costUsd: 0,
    });
    expect(claude.summary).toBe(
      'No findings on the lines this pull request changes.\n\nClaude triage: on, $0.0000 at API list prices.',
    );
  });
});
