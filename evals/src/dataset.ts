import { FINDING_ID_PATTERN, FindingSchema, SCANNER_TOOLS, SeveritySchema } from '@codewarden/core';
import { z } from 'zod';

/**
 * The eval dataset's file formats (ARCHITECTURE §4.4, §7). On disk the dataset is split in three
 * so that re-running the scanners never touches a human label:
 *
 * - `sources.json`: the third-party apps, each pinned to a commit (task 3.2).
 * - `captures/<id>.json`: what codewarden's own scan pipeline reported for one scan root (a
 *   pinned app, or one hand-made diff in `diffs/<name>/`), with scanner versions and a digest of
 *   codewarden's scanner rules.
 * - `cases/*.json`: one entry per labelled finding: the label, tags, split and twin link.
 *   A captured finding without an entry is unlabelled and takes no part in any metric.
 *
 * `loadDataset` joins them into `EvalCase` objects, the shape the runner and metrics use.
 *
 * Labels are written by people, with `npm run eval:label` (`label.ts`, `evals/LABELLING.md`).
 * Since D38 no label is drafted by Claude: the hand-made diffs are labelled by a person like
 * every other source. The schema still accepts `claude-draft` for old files; such a draft may
 * feed published numbers only after a person has reviewed it (D35), which `publishableCases`
 * enforces, and `eval:label` treats an unreviewed draft as unlabelled (D72).
 */

export const DATASET_SCHEMA_VERSION = 1;

/** `labelledBy` for labels Claude drafted. They count only after a person reviews them. */
export const DRAFT_LABELLER = 'claude-draft';

export const SPLITS = ['dev', 'test'] as const;
export type Split = (typeof SPLITS)[number];

/**
 * How a fix proposed for this case can be checked (task 3.7): the scanner rule no longer fires
 * on the patched file, the patched file still compiles, or an LLM judge scores it on a rubric.
 */
export const FIX_CHECKS = ['scanner-clears', 'compiles', 'rubric'] as const;
export type FixCheck = (typeof FIX_CHECKS)[number];

/** The tag every prompt-injection case carries; its clean twin must not carry it. */
export const INJECTION_TAG = 'prompt-injection';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const slug = z.string().max(64).regex(SLUG, 'must be lowercase letters, digits and single hyphens');
const commitSha = z.string().regex(/^[0-9a-f]{40}$/u, 'must be a full 40-character commit SHA');
const isoDate = z.iso.date();
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u, 'must be a sha256 hex digest');

/** Free text written by people: one or more lines, trimmed, bounded. */
const prose = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value === value.trim(), {
      message: 'must not start or end with whitespace',
    });

/** A person or `claude-draft`. Never an email address (CLAUDE.md). */
const labellerName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9 ._-]*$/u, 'must be a name, not an email address or handle');

// ---------------------------------------------------------------------------------------------
// sources.json

export const PinnedSourceSchema = z.strictObject({
  /** Used in capture IDs, case IDs and the checkout directory name. */
  id: slug,
  name: prose(100),
  /** HTTPS clone URL. */
  repository: z
    .url({ protocol: /^https$/u })
    .max(300)
    .refine((value) => !/[?#@]/u.test(value), {
      message: 'must not contain credentials, a query or a fragment',
    }),
  commit: commitSha,
  /** The tag or branch the commit was taken from, for people; the SHA is what is fetched. */
  ref: prose(100),
  committedAt: isoDate,
  license: prose(64),
  /** Why this commit. */
  reason: prose(1000),
  /**
   * Comment markers that label code for people (Juice Shop's `vuln-code-snippet`); comments
   * that start with one are removed from the checkout after the fetch, so the triage model never
   * reads a label in the code it judges. Line numbers are kept.
   */
  stripCommentMarkers: z.array(slug).max(16),
});
export type PinnedSource = z.infer<typeof PinnedSourceSchema>;

export const SourcesFileSchema = z
  .strictObject({
    schemaVersion: z.literal(DATASET_SCHEMA_VERSION),
    sources: z.array(PinnedSourceSchema).min(1),
  })
  .refine((file) => new Set(file.sources.map((source) => source.id)).size === file.sources.length, {
    message: 'source IDs must be unique',
    path: ['sources'],
  });
export type SourcesFile = z.infer<typeof SourcesFileSchema>;

// ---------------------------------------------------------------------------------------------
// captures/<id>.json

/** A capture's scan root: a pinned app's checkout, or one hand-made diff's tree. */
export const CaptureRootSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pinned-app'), source: slug, commit: commitSha }),
  /** `diffs/<name>/change.diff` applied to an empty repository gives `diffs/<name>/tree/`. */
  z.strictObject({ kind: z.literal('diff'), name: slug }),
]);
export type CaptureRoot = z.infer<typeof CaptureRootSchema>;

/** The capture ID for a root: the source ID, or `diff-<name>`. It is also the file name. */
export function captureIdFor(root: CaptureRoot): string {
  return root.kind === 'pinned-app' ? root.source : `diff-${root.name}`;
}

export const CaptureSchema = z
  .strictObject({
    schemaVersion: z.literal(DATASET_SCHEMA_VERSION),
    id: z.string().max(80).regex(SLUG),
    root: CaptureRootSchema,
    capturedAt: isoDate,
    /** sha256 over codewarden's vendored scanner rules and configs at capture time. */
    rulesDigest: sha256Hex,
    scanners: z
      .array(z.strictObject({ tool: z.enum(SCANNER_TOOLS), version: z.string().min(1).max(64) }))
      .length(SCANNER_TOOLS.length),
    findings: z.array(FindingSchema),
  })
  .refine((capture) => capture.id === captureIdFor(capture.root), {
    message: 'id must be the source ID, or diff-<name> for a diff',
    path: ['id'],
  })
  .refine(
    (capture) =>
      new Set(capture.scanners.map((scanner) => scanner.tool)).size === SCANNER_TOOLS.length,
    { message: 'each scanner must be listed once', path: ['scanners'] },
  )
  .refine(
    (capture) =>
      new Set(capture.findings.map((finding) => finding.id)).size === capture.findings.length,
    { message: 'finding IDs must be unique within a capture', path: ['findings'] },
  );
export type Capture = z.infer<typeof CaptureSchema>;

// ---------------------------------------------------------------------------------------------
// cases/*.json

export const ReviewSchema = z.discriminatedUnion('status', [
  /** Drafted, not yet checked by a person. Never used for published numbers. */
  z.strictObject({ status: z.literal('draft') }),
  z.strictObject({
    status: z.literal('reviewed'),
    reviewedBy: labellerName.refine((name) => name !== DRAFT_LABELLER, {
      message: 'a review must be by a person',
    }),
    reviewedAt: isoDate,
    /** Whether the reviewer kept the draft label or changed it (measures draft accuracy). */
    outcome: z.enum(['confirmed', 'corrected']),
  }),
]);
export type Review = z.infer<typeof ReviewSchema>;

export const LabelSchema = z
  .strictObject({
    /** Ground truth: the finding describes a vulnerability that is real and reachable in the app. */
    isRealVulnerability: z.boolean(),
    /** Severity in context (ARCHITECTURE §5 rubric); `info` for findings that aren't real. */
    expectedSeverity: SeveritySchema,
    /** Why, with the evidence (lines, data flow, documentation). Never a secret value. */
    notes: prose(2000),
    /** The person who labelled the finding, or `claude-draft`. */
    labelledBy: labellerName,
    labelledAt: isoDate,
    /** Only for `claude-draft` labels: whether a person has reviewed the draft yet. */
    review: ReviewSchema.optional(),
  })
  .refine((label) => (label.labelledBy === DRAFT_LABELLER) === (label.review !== undefined), {
    message: 'claude-draft labels need a review status, and only they have one',
    path: ['review'],
  });
export type Label = z.infer<typeof LabelSchema>;

const tag = z
  .string()
  .max(64)
  .regex(/^[a-z0-9][a-z0-9:-]*$/u, 'must be lowercase letters, digits, hyphens and colons');

export const CaseEntrySchema = z
  .strictObject({
    capture: z.string().max(80).regex(SLUG),
    findingId: z.string().regex(FINDING_ID_PATTERN),
    label: LabelSchema,
    tags: z.array(tag).max(32),
    split: z.enum(SPLITS),
    /** For a prompt-injection case: the ID of the clean case it mirrors. */
    injectionTwinOf: z.string().max(200).optional(),
    fixCheck: z.enum(FIX_CHECKS).optional(),
  })
  .refine((entry) => new Set(entry.tags).size === entry.tags.length, {
    message: 'tags must be unique',
    path: ['tags'],
  })
  .refine((entry) => entry.label.isRealVulnerability || entry.label.expectedSeverity === 'info', {
    message: 'a finding that is not a real vulnerability has expected severity info',
    path: ['label', 'expectedSeverity'],
  });
export type CaseEntry = z.infer<typeof CaseEntrySchema>;

export const CasesFileSchema = z.strictObject({
  schemaVersion: z.literal(DATASET_SCHEMA_VERSION),
  /** What the file holds, for people. */
  description: prose(500),
  cases: z.array(CaseEntrySchema),
});
export type CasesFile = z.infer<typeof CasesFileSchema>;

/** `<capture>:<finding ID>`: unique across the dataset, and stable while the finding is. */
export function caseIdFor(capture: string, findingId: string): string {
  return `${capture}:${findingId}`;
}

// ---------------------------------------------------------------------------------------------
// feedback/*.json (task 7.3)

/** The tag every case confirmed from reviewer feedback carries. */
export const FEEDBACK_TAG = 'reviewer-feedback';
/** Candidates from feedback join this split only, never `test` (PLAN.md task 7.3). */
export const FEEDBACK_SPLIT: Split = 'dev';

const fullName = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/u);

/** Where a feedback candidate came from: one `/codewarden fp|tp` reply on a codewarden comment. */
export const FeedbackProvenanceSchema = z.strictObject({
  kind: z.literal('reviewer-feedback'),
  /** The `finding_feedback` row's ID. */
  feedbackId: z.number().int().positive(),
  repository: fullName,
  pullRequest: z.number().int().positive(),
  /** The commit the commented finding was reported on. */
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
  signal: z.enum(['fp', 'tp']),
  /** From the comment's meta marker; null for comments posted before it existed. */
  tool: z.string().max(40).nullable(),
  ruleId: z.string().max(200).nullable(),
  /** The model that triaged the finding; null when it was posted unreviewed. */
  model: z.string().max(64).nullable(),
  receivedAt: isoDate,
});
export type FeedbackProvenance = z.infer<typeof FeedbackProvenanceSchema>;

/**
 * A person's confirmation of a candidate: the label, and the capture that holds the finding (a
 * pinned source for the repository at `provenance.commit`, captured with `npm run eval:capture`).
 */
export const FeedbackConfirmationSchema = z
  .strictObject({
    confirmedBy: labellerName.refine((name) => name !== DRAFT_LABELLER, {
      message: 'a confirmation must be by a person',
    }),
    confirmedAt: isoDate,
    capture: z.string().max(80).regex(SLUG),
    isRealVulnerability: z.boolean(),
    expectedSeverity: SeveritySchema,
    notes: prose(2000),
  })
  .refine((label) => label.isRealVulnerability || label.expectedSeverity === 'info', {
    message: 'a finding that is not a real vulnerability has expected severity info',
    path: ['expectedSeverity'],
  });
export type FeedbackConfirmation = z.infer<typeof FeedbackConfirmationSchema>;

export const FeedbackCandidateSchema = z.strictObject({
  findingId: z.string().regex(FINDING_ID_PATTERN),
  provenance: FeedbackProvenanceSchema,
  /** The reviewer's reason, already redacted: context for the person confirming. */
  reason: z.string().max(500).nullable(),
  /** Null until a person confirms the candidate; only then does it become a case. */
  confirmation: FeedbackConfirmationSchema.nullable(),
});
export type FeedbackCandidate = z.infer<typeof FeedbackCandidateSchema>;

export const FeedbackFileSchema = z
  .strictObject({
    schemaVersion: z.literal(DATASET_SCHEMA_VERSION),
    description: prose(500),
    candidates: z.array(FeedbackCandidateSchema),
  })
  .refine(
    (file) =>
      new Set(file.candidates.map((candidate) => candidate.provenance.feedbackId)).size ===
      file.candidates.length,
    { message: 'feedback IDs must be unique', path: ['candidates'] },
  );
export type FeedbackFile = z.infer<typeof FeedbackFileSchema>;

// ---------------------------------------------------------------------------------------------
// The joined case (ARCHITECTURE §4.4)

export const EvalCaseSourceSchema = z.discriminatedUnion('kind', [
  /** `repo` is the source ID in sources.json; the checkout is `.codewarden/eval-sources/<repo>`. */
  z.strictObject({ kind: z.literal('pinned-app'), repo: slug, commit: commitSha }),
  /** Paths relative to the dataset directory: the diff, and the tree it produces. */
  z.strictObject({ kind: z.literal('diff'), file: z.string(), root: z.string() }),
]);
export type EvalCaseSource = z.infer<typeof EvalCaseSourceSchema>;

export interface EvalCase {
  readonly id: string;
  readonly source: EvalCaseSource;
  readonly finding: z.infer<typeof FindingSchema>;
  readonly label: Label;
  readonly tags: readonly string[];
  readonly injectionTwinOf?: string;
  readonly fixCheck?: FixCheck;
  readonly split: Split;
  /** Set for cases confirmed from reviewer feedback (task 7.3). */
  readonly provenance?: FeedbackProvenance;
}

/** Paths of a diff case's files, relative to the dataset directory. */
export function diffPaths(name: string): { readonly file: string; readonly root: string } {
  return { file: `diffs/${name}/change.diff`, root: `diffs/${name}/tree` };
}

/** A label a person wrote, or a Claude draft a person has reviewed. */
export function isPublishable(label: Label): boolean {
  return label.labelledBy !== DRAFT_LABELLER || label.review?.status === 'reviewed';
}

/** Raised when draft labels would feed numbers that are meant to be published. */
export class UnreviewedLabelsError extends Error {
  readonly caseIds: readonly string[];

  constructor(caseIds: readonly string[]) {
    super(
      `${caseIds.length} case(s) have claude-draft labels that no person has reviewed; published numbers may only use labels a person wrote or reviewed`,
    );
    this.name = 'UnreviewedLabelsError';
    this.caseIds = caseIds;
  }
}

/**
 * The cases a published result may use. Throws when any label is an unreviewed draft, rather
 * than silently dropping it, so a published run never covers a different set than the one asked
 * for.
 */
export function publishableCases<T extends Pick<EvalCase, 'id' | 'label'>>(
  cases: readonly T[],
): readonly T[] {
  const drafts = cases.filter((evalCase) => !isPublishable(evalCase.label)).map(({ id }) => id);
  if (drafts.length > 0) throw new UnreviewedLabelsError(drafts);
  return cases;
}
