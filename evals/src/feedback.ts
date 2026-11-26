import { redactText } from '@codewarden/core';
import {
  DATASET_SCHEMA_VERSION,
  FeedbackCandidateSchema,
  type FeedbackCandidate,
  type FeedbackFile,
} from './dataset.js';
import { rate } from './metrics.js';

/**
 * Reviewer feedback as eval data (tasks 7.3 and 7.4). `npm run eval:import-feedback` turns
 * `finding_feedback` rows into unconfirmed candidates in `evals/dataset/feedback/`. A person
 * confirms one by filling in its `confirmation` (the label, and the capture that holds the
 * finding); the loader then joins it to the dev split, never test, and `npm run eval` scores it.
 */

/** The `finding_feedback` columns the import reads (`StoredFeedback` in `@codewarden/db`). */
export interface FeedbackRow {
  readonly id: number;
  readonly findingKey: string;
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly commitSha: string;
  readonly signal: string;
  readonly reason: string | null;
  readonly source: string;
  readonly tool: string | null;
  readonly ruleId: string | null;
  readonly triageModel: string | null;
  readonly createdAt: Date;
}

export const FEEDBACK_FILE_DESCRIPTION =
  'Candidate eval cases from /codewarden fp|tp replies on PR comments (npm run eval:import-feedback). ' +
  'Unconfirmed until a person fills in confirmation; confirmed cases join the dev split only.';

export interface ImportResult {
  readonly file: FeedbackFile;
  /** New candidates written. */
  readonly added: number;
  /** Rows already in the file (an earlier import that couldn't mark them exported). */
  readonly alreadyPresent: number;
  /** Rows that can't become a candidate (reactions, or a malformed row). */
  readonly skipped: number;
  /** Row IDs to mark exported: everything added or already present. */
  readonly exportedIds: readonly number[];
}

/**
 * Adds one unconfirmed candidate per reply row that isn't in the file yet. Pure: the CLI reads
 * the rows and the file, and writes both back. Reasons are redacted again before they are
 * stored, in case a row predates a redactor rule.
 */
export function importFeedback(
  rows: readonly FeedbackRow[],
  existing: FeedbackFile | undefined,
): ImportResult {
  const candidates: FeedbackCandidate[] = [...(existing?.candidates ?? [])];
  const known = new Set(candidates.map((candidate) => candidate.provenance.feedbackId));
  let added = 0;
  let alreadyPresent = 0;
  let skipped = 0;
  const exportedIds: number[] = [];
  for (const row of rows) {
    if (known.has(row.id)) {
      alreadyPresent += 1;
      exportedIds.push(row.id);
      continue;
    }
    const parsed = FeedbackCandidateSchema.safeParse({
      findingId: row.findingKey,
      provenance: {
        kind: 'reviewer-feedback',
        feedbackId: row.id,
        repository: row.repoFullName,
        pullRequest: row.prNumber,
        commit: row.commitSha,
        signal: row.signal,
        tool: row.tool,
        ruleId: row.ruleId,
        model: row.triageModel,
        receivedAt: row.createdAt.toISOString().slice(0, 10),
      },
      reason: row.reason === null ? null : redactText(row.reason).text.slice(0, 500),
      confirmation: null,
    });
    if (row.source !== 'reply' || !parsed.success) {
      skipped += 1;
      continue;
    }
    candidates.push(parsed.data);
    known.add(row.id);
    exportedIds.push(row.id);
    added += 1;
  }
  return {
    file: {
      schemaVersion: DATASET_SCHEMA_VERSION,
      description: existing?.description ?? FEEDBACK_FILE_DESCRIPTION,
      candidates,
    },
    added,
    alreadyPresent,
    skipped,
    exportedIds,
  };
}

/** Reviewer feedback on one slice (a rule or a model). */
export interface FeedbackSlice {
  /** Replies saying the finding is a false positive. */
  readonly fp: number;
  /** Replies saying it is a real vulnerability. */
  readonly tp: number;
  /**
   * tp / (fp + tp): the share of codewarden's posted findings that reviewers called real, the
   * reviewers' view of precision. Null without feedback.
   */
  readonly reviewerPrecision: number | null;
  /** Candidates a person has confirmed. */
  readonly confirmed: number;
  /** Of the confirmed, the share whose label agrees with the reviewer's reply. Null if none. */
  readonly agreement: number | null;
}

export interface FeedbackMetrics {
  readonly total: number;
  readonly unconfirmed: number;
  readonly overall: FeedbackSlice;
  /** Keyed by rule ID; `unknown` for comments posted before the meta marker. */
  readonly byRule: Readonly<Record<string, FeedbackSlice>>;
  /** Keyed by triage model; `untriaged` for findings posted without a verdict. */
  readonly byModel: Readonly<Record<string, FeedbackSlice>>;
}

function slice(candidates: readonly FeedbackCandidate[]): FeedbackSlice {
  const fp = candidates.filter((candidate) => candidate.provenance.signal === 'fp').length;
  const tp = candidates.length - fp;
  const confirmed = candidates.flatMap((candidate) =>
    candidate.confirmation === null ? [] : [candidate],
  );
  const agreed = confirmed.filter(
    (candidate) =>
      candidate.confirmation?.isRealVulnerability === (candidate.provenance.signal === 'tp'),
  ).length;
  return {
    fp,
    tp,
    reviewerPrecision: rate(tp, fp + tp),
    confirmed: confirmed.length,
    agreement: rate(agreed, confirmed.length),
  };
}

function groupBy(
  candidates: readonly FeedbackCandidate[],
  key: (candidate: FeedbackCandidate) => string,
): Record<string, FeedbackSlice> {
  const groups = new Map<string, FeedbackCandidate[]>();
  for (const candidate of candidates) {
    const name = key(candidate);
    groups.set(name, [...(groups.get(name) ?? []), candidate]);
  }
  return Object.fromEntries(
    [...groups.keys()].sort().map((name) => [name, slice(groups.get(name) ?? [])]),
  );
}

/** Feedback metrics per rule and per model (task 7.4), over every candidate in the dataset. */
export function feedbackMetrics(candidates: readonly FeedbackCandidate[]): FeedbackMetrics {
  return {
    total: candidates.length,
    unconfirmed: candidates.filter((candidate) => candidate.confirmation === null).length,
    overall: slice(candidates),
    byRule: groupBy(candidates, (candidate) => candidate.provenance.ruleId ?? 'unknown'),
    byModel: groupBy(candidates, (candidate) => candidate.provenance.model ?? 'untriaged'),
  };
}
