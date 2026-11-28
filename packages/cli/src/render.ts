import {
  lifetimeBudgetNotice,
  PROVIDER_LABELS,
  SEVERITIES,
  UNSAFE_CODE_POINT_RANGES,
  VERSION,
  type Effort,
  type Finding,
  type ScanReport,
  type Severity,
  type TriagedFinding,
  type TriageRun,
} from '@codewarden/core';
import type { OutputFormat } from './options.js';

/**
 * Output renderers for `codewarden scan`. Everything in a finding came from scanning untrusted
 * code. Text output escapes control and bidi characters (file paths may legally contain them,
 * DECISIONS D22); JSON and SARIF are escaped by JSON.stringify.
 */

/** A triage run and the settings it used, when triage ran. */
export interface TriageView {
  readonly run: TriageRun;
  readonly model: string;
  readonly effort: Effort;
}

export const triageById = (view: TriageView | undefined): ReadonlyMap<string, TriagedFinding> =>
  new Map((view?.run.results ?? []).map((result) => [result.finding.id, result]));

const median = (values: readonly number[]): number | undefined => {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

function triageLine(result: TriagedFinding): string {
  const outcome = result.outcome;
  if (outcome === undefined) return `Triage: skipped (${result.note ?? result.status})`;
  const v = outcome.verdict;
  const parts = [
    `Triage: ${v.verdict}`,
    `severity ${v.severity}`,
    v.exploitability,
    `confidence ${v.confidence}`,
  ];
  if (result.status === 'needs-human' && result.note !== undefined) parts.push(result.note);
  if (outcome.visibility === 'collapsed') parts.push('likely false positive');
  if (outcome.dismissalOverridden) parts.push('kept visible: cannot be dismissed');
  return parts.map(escapeTerminal).join(' · ');
}

function triageSummary(view: TriageView): string[] {
  const { run } = view;
  const latency = median(
    run.results.flatMap((r) => (r.meta === undefined ? [] : [r.meta.latencyMs])),
  );
  const usage = run.results.flatMap((r) => r.meta?.usage ?? []);
  const promptTokens = usage.reduce(
    (sum, u) => sum + u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens,
    0,
  );
  const cacheRead = usage.reduce((sum, u) => sum + u.cacheReadInputTokens, 0);
  const lines = [
    `Triage: ${view.model}, effort ${view.effort}, prompt ${run.promptVersion}: ${run.calls} call(s), $${run.costUsd.toFixed(4)} at API list prices${run.costEstimated ? ' (estimated)' : ''}` +
      (latency === undefined ? '' : `, median latency ${(latency / 1000).toFixed(1)} s`) +
      (promptTokens === 0 ? '' : `, cache hits ${Math.round((100 * cacheRead) / promptTokens)}%`) +
      '.',
  ];
  const needHuman = run.results.filter((r) => r.status === 'needs-human').length;
  const notTriaged = run.results.filter((r) => r.status.startsWith('skipped')).length;
  if (needHuman + notTriaged > 0)
    lines.push(`${needHuman} need a human; ${notTriaged} not triaged.`);
  const lifetime = run.lifetimeBudget;
  if (lifetime !== undefined) {
    lines.push(
      `Lifetime ${PROVIDER_LABELS[lifetime.provider]} triage budget: US$${lifetime.remainingUsd.toFixed(4)} of US$${lifetime.limitUsd.toFixed(2)} left.`,
    );
  }
  return lines;
}

const isUnsafe = (codePoint: number): boolean =>
  UNSAFE_CODE_POINT_RANGES.some(([from, to]) => codePoint >= from && codePoint <= to);

/** Show control, bidi and line-break characters as `\u{..}` escapes, so text can't drive a terminal. */
export function escapeTerminal(text: string): string {
  let out = '';
  for (const ch of text) {
    const codePoint = ch.codePointAt(0) ?? 0;
    out +=
      isUnsafe(codePoint) || codePoint === 0x0a || codePoint === 0x0d
        ? `\\u{${codePoint.toString(16)}}`
        : ch;
  }
  return out;
}

function summaryCounts(findings: readonly Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of findings) counts[finding.scannerSeverity] += 1;
  return counts;
}

function location(finding: Finding): string {
  const { path, startLine, startColumn } = finding.location;
  if (finding.category === 'dependency') return escapeTerminal(path);
  return `${escapeTerminal(path)}:${startLine}${startColumn === undefined ? '' : `:${startColumn}`}`;
}

function details(finding: Finding): string {
  const parts = [finding.tool, finding.ruleId, ...finding.cwe, ...finding.owasp];
  if (finding.category === 'dependency') {
    const { name, version, fixedVersions } = finding.dependency;
    const fix =
      fixedVersions.length > 0 ? `fixed in ${fixedVersions.join(', ')}` : 'no fixed version';
    parts.push(`${name}@${version} (${fix})`);
  }
  if (finding.category === 'secret') parts.push(finding.secret.redactedMatch);
  return parts.map(escapeTerminal).join(' · ');
}

const MESSAGE_PREVIEW = 300;
const preview = (message: string): string => {
  const flat = message.replace(/\s+/gu, ' ').trim();
  return flat.length > MESSAGE_PREVIEW ? `${flat.slice(0, MESSAGE_PREVIEW - 1)}…` : flat;
};

/** Human-readable report. */
export function renderText(
  report: ScanReport,
  options: { diffMode: boolean; triage?: TriageView | undefined },
): string {
  const lines: string[] = [];
  const triaged = triageById(options.triage);
  for (const finding of report.findings) {
    lines.push(
      `${finding.scannerSeverity.toUpperCase().padEnd(8)} ${location(finding)}  ${escapeTerminal(finding.title)}`,
    );
    lines.push(`         ${details(finding)}`);
    const message = preview(finding.message);
    if (message !== '' && message !== finding.title)
      lines.push(`         ${escapeTerminal(message)}`);
    const result = triaged.get(finding.id);
    if (result !== undefined) {
      lines.push(`         ${triageLine(result)}`);
      const reasoning = result.outcome?.verdict.reasoning;
      if (reasoning !== undefined && reasoning !== '') {
        lines.push(`         ${escapeTerminal(preview(reasoning))}`);
      }
    }
    lines.push('');
  }

  const counts = summaryCounts(report.findings);
  const breakdown = SEVERITIES.filter((s) => counts[s] > 0).map((s) => `${counts[s]} ${s}`);
  const total = report.findings.length;
  const scope = options.diffMode ? ' in the changed lines' : '';
  // The lifetime-budget notice (D77) opens the summary: used up, or 80% or more spent.
  const notice = lifetimeBudgetNotice(options.triage?.run.lifetimeBudget);
  if (notice !== undefined)
    lines.push(notice.level === 'exhausted' ? `NOTICE: ${notice.text}` : `WARNING: ${notice.text}`);
  lines.push(
    total === 0
      ? `No findings${scope}.`
      : `${total} finding${total === 1 ? '' : 's'}${scope}: ${breakdown.join(', ')}.`,
  );
  lines.push(
    `Scanners: ${report.scanners
      .map((s) =>
        s.status === 'ok'
          ? `${s.tool} ${s.version ?? '?'} (${s.findings} found)`
          : `${s.tool} FAILED`,
      )
      .join(', ')}.`,
  );
  const problems = report.scanners.reduce((sum, s) => sum + s.problems.length, 0);
  if (problems > 0) {
    lines.push(
      `${problems} scanner result${problems === 1 ? '' : 's'} could not be read (details: --format json).`,
    );
  }
  if (report.diffProblems.length > 0) {
    lines.push(`The diff had ${report.diffProblems.length} problem(s) (details: --format json).`);
  }
  if (options.triage !== undefined) lines.push(...triageSummary(options.triage));
  if (!report.complete)
    lines.push('The scan is INCOMPLETE: a scanner failed, so this is not a clean result.');
  return `${lines.join('\n')}\n`;
}

/** Machine-readable report: every finding and scanner summary. */
export function renderJson(
  report: ScanReport,
  options: { diffMode: boolean; triage?: TriageView | undefined },
): string {
  const view = options.triage;
  const document = {
    tool: 'codewarden',
    version: VERSION,
    complete: report.complete,
    diffMode: options.diffMode,
    triage:
      view === undefined
        ? { status: 'not-run' }
        : {
            status: 'run',
            model: view.model,
            effort: view.effort,
            promptVersion: view.run.promptVersion,
            calls: view.run.calls,
            costUsd: view.run.costUsd,
            costEstimated: view.run.costEstimated,
            ...(view.run.provider === undefined ? {} : { provider: view.run.provider }),
            ...(view.run.lifetimeBudget === undefined
              ? {}
              : {
                  lifetimeBudget: {
                    provider: view.run.lifetimeBudget.provider,
                    limitUsd: view.run.lifetimeBudget.limitUsd,
                    spentUsd: view.run.lifetimeBudget.spentUsd,
                    remainingUsd: view.run.lifetimeBudget.remainingUsd,
                    exhausted: view.run.lifetimeBudget.exhausted,
                    notice: lifetimeBudgetNotice(view.run.lifetimeBudget)?.text ?? null,
                  },
                }),
            results: view.run.results.map((r) => ({
              findingId: r.finding.id,
              status: r.status,
              note: r.note ?? null,
              verdict: r.outcome?.verdict ?? null,
              visibility: r.outcome?.visibility ?? null,
              dismissalOverridden: r.outcome?.dismissalOverridden ?? false,
              policyNotes: r.outcome?.policyNotes ?? [],
            })),
          },
    summary: { total: report.findings.length, bySeverity: summaryCounts(report.findings) },
    findings: report.findings,
    scanners: report.scanners,
    diffProblems: report.diffProblems,
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

const SARIF_LEVEL: Readonly<Record<Severity, 'error' | 'warning' | 'note'>> = {
  critical: 'error',
  high: 'error',
  medium: 'warning',
  low: 'note',
  info: 'note',
};

// GitHub code scanning ranks alerts by a rule's `security-severity` (0.0 to 10.0): over 9.0
// critical, 7.0 to 8.9 high, 4.0 to 6.9 medium, below that low. Verify when uploading (M4).
const SECURITY_SEVERITY: Readonly<Record<Severity, string | undefined>> = {
  critical: '9.5',
  high: '8.0',
  medium: '5.5',
  low: '2.0',
  info: undefined,
};

/** A repo-relative path as a URI reference: each segment percent-encoded. */
const toUri = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** SARIF 2.1.0 with one run for codewarden; validates against core's `SarifLogSchema`. */
export function renderSarif(report: ScanReport, triage?: TriageView): string {
  const triaged = triageById(triage);
  const rules: { id: string; findings: Finding[] }[] = [];
  for (const finding of report.findings) {
    const rule = rules.find((r) => r.id === finding.ruleId);
    if (rule === undefined) rules.push({ id: finding.ruleId, findings: [finding] });
    else rule.findings.push(finding);
  }
  const ruleIndex = new Map(rules.map((rule, index) => [rule.id, index]));

  const log = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'codewarden',
            semanticVersion: VERSION,
            rules: rules.map(({ id, findings }) => {
              const [first] = findings;
              const worst = findings
                .map((f) => f.scannerSeverity)
                .sort((a, b) => SEVERITIES.indexOf(a) - SEVERITIES.indexOf(b))[0];
              const securitySeverity = worst === undefined ? undefined : SECURITY_SEVERITY[worst];
              return {
                id,
                name: id,
                shortDescription: { text: first?.title ?? id },
                properties: {
                  tool: first?.tool,
                  tags: [...new Set(findings.flatMap((f) => [...f.cwe, ...f.owasp]))],
                  ...(securitySeverity === undefined
                    ? {}
                    : { 'security-severity': securitySeverity }),
                },
              };
            }),
          },
        },
        invocations: [{ executionSuccessful: report.complete }],
        results: report.findings.map((finding) => {
          const { path, startLine, endLine, startColumn, endColumn } = finding.location;
          return {
            ruleId: finding.ruleId,
            ruleIndex: ruleIndex.get(finding.ruleId),
            level: SARIF_LEVEL[finding.scannerSeverity],
            message: { text: finding.message || finding.title },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: toUri(path), uriBaseId: '%SRCROOT%' },
                  region: { startLine, endLine, startColumn, endColumn },
                },
              },
            ],
            partialFingerprints: { 'codewardenFinding/v1': finding.id },
            properties: {
              severity: finding.scannerSeverity,
              tool: finding.tool,
              category: finding.category,
              inDiff: finding.inDiff,
              cwe: finding.cwe,
              owasp: finding.owasp,
              ...(finding.category === 'dependency' ? { dependency: finding.dependency } : {}),
              ...(finding.category === 'secret' ? { secret: finding.secret } : {}),
              ...(triaged.has(finding.id)
                ? {
                    triage: {
                      status: triaged.get(finding.id)?.status,
                      verdict: triaged.get(finding.id)?.outcome?.verdict ?? null,
                    },
                  }
                : {}),
            },
          };
        }),
      },
    ],
  };
  return `${JSON.stringify(log, null, 2)}\n`;
}

export function renderReport(
  report: ScanReport,
  format: OutputFormat,
  options: { diffMode: boolean; triage?: TriageView | undefined },
): string {
  switch (format) {
    case 'text':
      return renderText(report, options);
    case 'json':
      return renderJson(report, options);
    case 'sarif':
      return renderSarif(report, options.triage);
  }
}
