import {
  fencedCodeBlock,
  sanitiseForMarkdown,
  type Finding,
  type LineRange,
  type Severity,
  type TriageVerdict,
} from '@codewarden/core';
import type { CheckConclusion, ScanResult } from './review-contract.js';

/**
 * PR comments and check-run text (task 4.7). Every string that came from a scanner, the scanned
 * repository or the model goes through `sanitiseForMarkdown`: no HTML, links, images, pings or
 * issue references, and lengths are capped. Paths and rule IDs are sanitised the same way.
 */

export interface ReviewedFinding {
  readonly finding: Finding;
  /** Absent when triage didn't run or skipped this finding. */
  readonly verdict: TriageVerdict | undefined;
  readonly note: string | undefined;
}

/**
 * How triage went for the review: run, off (no key), skipped because the daily budget is spent,
 * or skipped because the PR comes from a fork (D85).
 */
export type TriageMode = 'run' | 'no-credentials' | 'daily-budget' | 'fork';

const UNREVIEWED: Record<Exclude<TriageMode, 'run'>, string> = {
  'no-credentials': 'triage is off for this installation',
  'daily-budget': "today's triage budget for this installation is spent",
  fork: 'pull requests from forks are scanned only, without triage',
};

/** Who triages, as named in review text: Claude by default, OpenAI with that provider (D77). */
export const DEFAULT_REVIEWER = 'Claude';

/** The lifetime-budget notice (D77) as a review's or check run's first line. Fixed text. */
const noticeLines = (notice: string | undefined): string[] =>
  notice === undefined ? [] : [`**${notice}**`];

export const findingMarker = (id: string): string => `<!-- codewarden:finding:${id} -->`;
export const reviewMarker = (workflowId: string): string =>
  `<!-- codewarden:review:${workflowId.replace(/[^A-Za-z0-9:]/gu, '')} -->`;
const MARKER = /<!-- codewarden:finding:([0-9a-f]{32}) -->/gu;

/**
 * What a finding comment was about, for reviewer feedback (task 7.1): the tool, the rule and the
 * model that triaged it (`-` when it was posted unreviewed). Values are percent-encoded, so the
 * marker can't be closed early. Like the finding marker, it counts only in the App's comments.
 */
export interface FindingMeta {
  readonly tool: string;
  readonly ruleId: string;
  readonly model: string | undefined;
}

const UNTRIAGED = '-';
const META_VALUE = "[A-Za-z0-9%._~!*'()-]";
const META_MARKER = new RegExp(
  `<!-- codewarden:meta:([a-z-]{1,20}):(${META_VALUE}{1,600}):(${META_VALUE}{1,200}) -->`,
  'u',
);

export const findingMetaMarker = (meta: FindingMeta): string =>
  `<!-- codewarden:meta:${meta.tool}:${encodeURIComponent(meta.ruleId.slice(0, 200))}:${
    meta.model === undefined ? UNTRIAGED : encodeURIComponent(meta.model.slice(0, 64))
  } -->`;

/** The meta marker of a finding comment, or undefined when it has none (older comments). */
export function parseFindingMeta(body: string): FindingMeta | undefined {
  const match = META_MARKER.exec(body);
  if (match === null) return undefined;
  const [, tool = '', rule = '', model = ''] = match;
  try {
    return {
      tool,
      ruleId: decodeURIComponent(rule),
      model: model === UNTRIAGED ? undefined : decodeURIComponent(model),
    };
  } catch {
    return undefined;
  }
}

/** Finding IDs marked in a comment or review body. */
export function markedFindings(body: string): string[] {
  return Array.from(body.matchAll(MARKER), (match) => match[1] ?? '').filter((id) => id !== '');
}

export const severityOf = (reviewed: ReviewedFinding): Severity =>
  reviewed.verdict?.severity ?? reviewed.finding.scannerSeverity;

/** The first line of the finding that the PR added, for an inline comment; else undefined. */
export function commentLine(finding: Finding, added: readonly LineRange[]): number | undefined {
  const { startLine, endLine } = finding.location;
  for (const range of added) {
    const line = Math.max(startLine, range.start);
    if (line <= Math.min(endLine, range.end)) return line;
  }
  return undefined;
}

const text = (value: string, max: number): string => sanitiseForMarkdown(value, max);
const label = (value: string): string => value.replaceAll('_', ' ');

function triageLines(reviewed: ReviewedFinding, triage: TriageMode, reviewer: string): string[] {
  const { verdict } = reviewed;
  if (verdict === undefined) {
    return [
      triage !== 'run'
        ? `_Not reviewed by ${reviewer}: ${UNREVIEWED[triage]}._`
        : `_Not reviewed by ${reviewer}: ${text(reviewed.note ?? 'skipped', 200)}._`,
    ];
  }
  const lines = [
    `**Triage:** ${label(verdict.verdict)}, ${label(verdict.exploitability)}, ${verdict.confidence} confidence.`,
    text(verdict.reasoning, 1200),
  ];
  if (verdict.attackScenario !== undefined) {
    lines.push(`**Attack scenario:** ${text(verdict.attackScenario, 600)}`);
  }
  if (verdict.fix !== undefined) {
    lines.push(`**Suggested fix:** ${text(verdict.fix.summary, 300)}`);
    lines.push(fencedCodeBlock(verdict.fix.patch.slice(0, 4000), 'diff'));
  }
  return lines;
}

function dependencyLine(finding: Finding): string | undefined {
  if (finding.category !== 'dependency') return undefined;
  const { name, version, fixedVersions } = finding.dependency;
  const fixed =
    fixedVersions.length > 0 ? `; fixed in ${fixedVersions.slice(0, 3).join(', ')}` : '';
  return text(`${name} ${version}${fixed}`, 300);
}

/**
 * An inline review comment for one finding, ending with its hidden markers. `model` is the
 * triage model, named in the meta marker when this finding has a verdict; `reviewer` names the
 * provider in the "not reviewed" line.
 */
export function renderFindingComment(
  reviewed: ReviewedFinding,
  triage: TriageMode,
  model?: string,
  reviewer: string = DEFAULT_REVIEWER,
): string {
  const { finding } = reviewed;
  const lines = [
    `**codewarden · ${severityOf(reviewed)} · ${text(finding.title, 200)}**`,
    `${text(finding.tool, 40)} rule ${text(finding.ruleId, 200)}`,
    text(finding.message, 1000),
  ];
  const dependency = dependencyLine(finding);
  if (dependency !== undefined) lines.push(`**Package:** ${dependency}`);
  lines.push(
    ...triageLines(reviewed, triage, reviewer),
    findingMarker(finding.id) +
      findingMetaMarker({
        tool: finding.tool,
        ruleId: finding.ruleId,
        model: reviewed.verdict === undefined ? undefined : model,
      }),
  );
  return lines.join('\n\n');
}

export interface ReviewSummaryInput {
  readonly workflowId: string;
  readonly inline: readonly ReviewedFinding[];
  /** Shown findings not on an added line (lockfiles, for example): listed in the review body. */
  readonly listed: readonly ReviewedFinding[];
  readonly collapsed: number;
  readonly triage: TriageMode;
  /** The lifetime-budget notice (D77), shown first when the budget is used up or 80% spent. */
  readonly budgetNotice?: string | undefined;
}

/** The review body: counts, the findings without an inline comment, and the hidden markers. */
export function renderReviewBody(input: ReviewSummaryInput): string {
  const total = input.inline.length + input.listed.length;
  const lines = [
    ...noticeLines(input.budgetNotice),
    `**codewarden** found ${String(total)} new finding${total === 1 ? '' : 's'} in this commit` +
      (input.inline.length > 0 ? ` (${String(input.inline.length)} commented inline).` : '.'),
  ];
  if (input.collapsed > 0) {
    lines.push(
      `${String(input.collapsed)} likely false positive(s) are counted but not commented.`,
    );
  }
  if (input.triage !== 'run') {
    lines.push(`Findings are unreviewed scanner output: ${UNREVIEWED[input.triage]}.`);
  }
  for (const reviewed of input.listed) {
    const { finding } = reviewed;
    lines.push(
      `- **${severityOf(reviewed)}** ${text(finding.title, 200)} in ${text(finding.location.path, 300)}` +
        ` line ${String(finding.location.startLine)}` +
        (dependencyLine(finding) === undefined ? '' : `: ${dependencyLine(finding) ?? ''}`) +
        ` ${findingMarker(finding.id)}`,
    );
  }
  lines.push(reviewMarker(input.workflowId));
  return lines.join('\n\n');
}

export interface CheckOutputInput {
  readonly conclusion: CheckConclusion;
  readonly scan: ScanResult;
  readonly shown: readonly ReviewedFinding[];
  readonly collapsed: number;
  readonly triage: TriageMode;
  readonly costUsd: number;
  /** The lifetime-budget notice (D77), shown first when the budget is used up or 80% spent. */
  readonly budgetNotice?: string | undefined;
  /** Who triages (default Claude). */
  readonly reviewer?: string | undefined;
}

/** The check run's title and summary. */
export function renderCheckOutput(input: CheckOutputInput): { title: string; summary: string } {
  const counts = new Map<Severity, number>();
  for (const reviewed of input.shown) {
    counts.set(severityOf(reviewed), (counts.get(severityOf(reviewed)) ?? 0) + 1);
  }
  const bySeverity = (['critical', 'high', 'medium', 'low', 'info'] as const)
    .filter((severity) => (counts.get(severity) ?? 0) > 0)
    .map((severity) => `${String(counts.get(severity))} ${severity}`)
    .join(', ');
  const title =
    input.conclusion === 'neutral'
      ? 'Incomplete scan'
      : input.shown.length === 0
        ? 'No findings'
        : `${String(input.shown.length)} finding${input.shown.length === 1 ? '' : 's'}`;
  const lines = [
    ...noticeLines(input.budgetNotice),
    input.shown.length === 0
      ? 'No findings on the lines this pull request changes.'
      : `Findings: ${bySeverity}.`,
  ];
  const reviewer = input.reviewer ?? DEFAULT_REVIEWER;
  if (input.collapsed > 0)
    lines.push(`Likely false positives (not commented): ${String(input.collapsed)}.`);
  if (!input.scan.complete) {
    lines.push(
      `Some scanners failed (${input.scan.failedScanners.map((tool) => text(tool, 40)).join(', ')}), so the result can't be a pass.`,
    );
  }
  lines.push(
    input.triage !== 'run'
      ? `${reviewer} triage: not run, ${UNREVIEWED[input.triage]} (findings are unreviewed scanner output).`
      : `${reviewer} triage: on, $${input.costUsd.toFixed(4)} at API list prices.`,
  );
  return { title, summary: lines.join('\n\n') };
}
