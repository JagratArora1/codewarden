import { buildFindings, type FindingDraft, type ScannerTool } from '../finding.js';
import type { SarifReadResult, SarifRecord } from '../sarif.js';
import type { ScannerOutput } from './types.js';

const where = (runIndex: number, resultIndex: number | undefined): string =>
  resultIndex === undefined ? `run ${runIndex}` : `run ${runIndex}, result ${resultIndex}`;

export interface SarifFindingsOptions {
  readonly tool: ScannerTool;
  /** Runs whose `tool.driver.name` doesn't match are not this scanner's output and are refused. */
  readonly driverName: RegExp;
  /** Map one record to a draft, or to a value-free reason it can't be one. */
  readonly toDraft: (record: SarifRecord) => FindingDraft | { readonly problem: string };
}

/**
 * Turn a read SARIF log into findings with one adapter's mapping. Every result that doesn't
 * become a finding (skipped by the reader, refused by the mapping, rejected by the finding
 * schema, from another tool's run, or past the result cap) is reported in `problems`.
 */
export function findingsFromSarif(
  read: SarifReadResult,
  options: SarifFindingsOptions,
): ScannerOutput {
  const problems: string[] = read.skipped.map(
    (skip) => `${where(skip.runIndex, skip.resultIndex)}: ${skip.reason}`,
  );
  if (read.truncated > 0) {
    problems.push(`${read.truncated} results were not read: the result limit was reached`);
  }

  const foreignRuns = new Set(
    read.runs.filter((run) => !options.driverName.test(run.toolName)).map((run) => run.runIndex),
  );
  for (const runIndex of foreignRuns) {
    problems.push(`${where(runIndex, undefined)}: not ${options.tool} output, ignored`);
  }

  const drafts: FindingDraft[] = [];
  const sources: SarifRecord[] = [];
  for (const record of read.records) {
    if (foreignRuns.has(record.runIndex)) continue;
    const draft = options.toDraft(record);
    if ('problem' in draft) {
      problems.push(`${where(record.runIndex, record.resultIndex)}: ${draft.problem}`);
      continue;
    }
    drafts.push(draft);
    sources.push(record);
  }

  const built = buildFindings(drafts);
  for (const rejected of built.rejected) {
    const source = sources[rejected.index];
    const label =
      source === undefined ? 'unknown result' : where(source.runIndex, source.resultIndex);
    problems.push(`${label}: ${rejected.issues.join('; ')}`);
  }

  const ownRuns = read.runs.filter((run) => !foreignRuns.has(run.runIndex));
  const flags = ownRuns.flatMap((run) =>
    run.executionSuccessful === undefined ? [] : [run.executionSuccessful],
  );
  return {
    tool: options.tool,
    findings: built.findings,
    problems,
    executionSuccessful: flags.length === 0 ? undefined : flags.every(Boolean),
  };
}

/** The first sentence of a description, without its full stop: a usable one-line title. */
export function firstSentence(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  const match = /^(.+?[.!?])(?:\s|$)/u.exec(flat);
  const sentence = match?.[1] ?? flat;
  return sentence.replace(/\.$/u, '');
}
