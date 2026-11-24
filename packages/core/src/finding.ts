import { createHash } from 'node:crypto';
import { z } from 'zod';
import { SeveritySchema, type Severity } from './severity.js';

/**
 * The finding model (ARCHITECTURE §4.1): one shape for every scanner result, whichever tool
 * produced it. Adapters turn scanner output into `FindingDraft`s and call `buildFindings`, which
 * normalises text and tags, validates, and assigns stable IDs.
 *
 * Everything in a finding came from scanner output about attacker-controllable code, so it is
 * untrusted data. The schema keeps paths repo-relative and text free of control characters;
 * renderers still escape everything they print.
 */

export const SCANNER_TOOLS = ['semgrep', 'gitleaks', 'osv-scanner'] as const;
export type ScannerTool = (typeof SCANNER_TOOLS)[number];

export const FINDING_CATEGORIES = ['sast', 'secret', 'dependency'] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

/** Which tools may report each category. Semgrep can also report hard-coded credentials. */
export const CATEGORY_TOOLS = {
  sast: ['semgrep'],
  secret: ['gitleaks', 'semgrep'],
  dependency: ['osv-scanner'],
} as const satisfies Record<FindingCategory, readonly ScannerTool[]>;

/** Length and count caps. The builder truncates text to fit; identifiers that don't fit are rejected. */
export const FINDING_LIMITS = {
  idLength: 32,
  ruleIdLength: 256,
  titleLength: 200,
  messageLength: 4000,
  pathLength: 4096,
  labelLength: 256,
  tagCount: 64,
  listLength: 256,
} as const;

/** Versioned domain tag for the fingerprint. Changing the fingerprint inputs means bumping it. */
export const FINGERPRINT_SCHEME = 'codewarden-finding/v1';

// C0 controls except tab and newline, DEL, C1 controls (ESC starts terminal escape sequences),
// and the Unicode bidirectional controls behind "Trojan Source" (CVE-2021-42574).
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const UNSAFE_TEXT_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F؜‎‏‪-‮⁦-⁩]/gu;
const hasUnsafeChars = (text: string): boolean => text.search(UNSAFE_TEXT_CHARS) !== -1;

/** One line of text: no control characters, tabs or newlines, no surrounding whitespace. */
function singleLine(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !hasUnsafeChars(value) && !/[\t\n]/u.test(value), {
      message: 'must be a single line without control characters',
    })
    .refine((value) => value === value.trim(), {
      message: 'must not start or end with whitespace',
    });
}

const multiLineText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !hasUnsafeChars(value), {
      message: 'must not contain control characters other than tab and newline',
    });

/**
 * A path relative to the scan root, `/`-separated, that cannot climb out of it: no absolute
 * paths, drive letters, empty segments, or `.`/`..` segments (checked with `\` as a separator too,
 * since Windows treats it as one). Other characters are allowed because real files have them,
 * and refusing them would let a repo hide findings by naming files oddly.
 */
export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > FINDING_LIMITS.pathLength || path.includes('\0')) {
    return false;
  }
  if (/^[/\\]/u.test(path) || /^[A-Za-z]:/u.test(path)) return false;
  return path
    .split('/')
    .every(
      (segment) =>
        segment !== '' && segment.split('\\').every((part) => part !== '.' && part !== '..'),
    );
}

const lineNumber = z.int().min(1);
const columnNumber = z.int().min(1);

export const FindingLocationSchema = z
  .strictObject({
    path: z.string().refine(isSafeRelativePath, {
      message: 'must be a relative path inside the scan root',
    }),
    startLine: lineNumber,
    endLine: lineNumber,
    startColumn: columnNumber.optional(),
    endColumn: columnNumber.optional(),
  })
  .refine((location) => location.endLine >= location.startLine, {
    message: 'endLine must not be before startLine',
    path: ['endLine'],
  })
  .refine(
    (location) =>
      location.startLine !== location.endLine ||
      location.startColumn === undefined ||
      location.endColumn === undefined ||
      location.endColumn >= location.startColumn,
    { message: 'endColumn must not be before startColumn', path: ['endColumn'] },
  );
export type FindingLocation = z.infer<typeof FindingLocationSchema>;

export const CweIdSchema = z.string().regex(/^CWE-[1-9]\d{0,5}$/u);
export const OwaspIdSchema = z.string().regex(/^A\d{2}:\d{4}$/u);

export const DependencyInfoSchema = z.strictObject({
  ecosystem: singleLine(FINDING_LIMITS.labelLength),
  name: singleLine(FINDING_LIMITS.labelLength),
  version: singleLine(FINDING_LIMITS.labelLength),
  fixedVersions: z.array(singleLine(FINDING_LIMITS.labelLength)).max(FINDING_LIMITS.listLength),
  advisoryIds: z.array(singleLine(FINDING_LIMITS.labelLength)).max(FINDING_LIMITS.listLength),
});
export type DependencyInfo = z.infer<typeof DependencyInfoSchema>;

/** The raw secret is never stored: only a redacted form and a hex digest prefix of it (§8.4). */
export const SecretInfoSchema = z.strictObject({
  redactedMatch: singleLine(FINDING_LIMITS.labelLength),
  fingerprint: z.string().regex(/^[0-9a-f]{6,64}$/u),
});
export type SecretInfo = z.infer<typeof SecretInfoSchema>;

export const FindingProvenanceSchema = z.strictObject({
  sarifRunIndex: z.int().min(0),
  sarifResultIndex: z.int().min(0),
  scannerVersion: singleLine(64),
});
export type FindingProvenance = z.infer<typeof FindingProvenanceSchema>;

export const FINDING_ID_PATTERN = /^[0-9a-f]{32}$/u;

const findingFields = {
  id: z.string().regex(FINDING_ID_PATTERN),
  ruleId: singleLine(FINDING_LIMITS.ruleIdLength),
  title: singleLine(FINDING_LIMITS.titleLength),
  /** Scanner text: untrusted, and redacted before it reaches the LLM, logs or GitHub. */
  message: multiLineText(FINDING_LIMITS.messageLength),
  scannerSeverity: SeveritySchema,
  location: FindingLocationSchema,
  cwe: z.array(CweIdSchema).max(FINDING_LIMITS.tagCount),
  owasp: z.array(OwaspIdSchema).max(FINDING_LIMITS.tagCount),
  /** True when the location intersects an added or modified line of the diff under review. */
  inDiff: z.boolean(),
  provenance: FindingProvenanceSchema,
};

/**
 * A finding is a union on `category`: secret findings always carry `secret`, dependency findings
 * always carry `dependency`, and no other finding carries either (strict objects reject them).
 */
export const FindingSchema = z.discriminatedUnion('category', [
  z.strictObject({
    ...findingFields,
    category: z.literal('sast'),
    tool: z.enum(CATEGORY_TOOLS.sast),
  }),
  z.strictObject({
    ...findingFields,
    category: z.literal('secret'),
    tool: z.enum(CATEGORY_TOOLS.secret),
    secret: SecretInfoSchema,
  }),
  z.strictObject({
    ...findingFields,
    category: z.literal('dependency'),
    tool: z.enum(CATEGORY_TOOLS.dependency),
    dependency: DependencyInfoSchema,
  }),
]);
export type Finding = z.infer<typeof FindingSchema>;

// ---------------------------------------------------------------------------------------------
// Fingerprints

/**
 * Normalise matched source text for fingerprinting: Unicode NFC, every whitespace run (including
 * line breaks and CRLF) collapsed to one space, trimmed. Re-indenting or reflowing a line, or a
 * checkout with different line endings, keeps the same fingerprint.
 */
export function normaliseSnippet(text: string): string {
  return text.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

export interface FingerprintInput {
  readonly tool: ScannerTool;
  readonly ruleId: string;
  readonly path: string;
  /** What the finding is about, per category (see `buildFindings`). */
  readonly content: string;
  /** 0 for the first finding with this tool, rule, path and content; 1 for the next; and so on. */
  readonly occurrence: number;
}

/**
 * sha256 over an unambiguous JSON encoding of the inputs, truncated to 128 bits (32 hex
 * characters). Line numbers are deliberately not an input, so a finding keeps its ID when code
 * above it moves.
 */
export function computeFingerprint(input: FingerprintInput): string {
  const material = JSON.stringify([
    FINGERPRINT_SCHEME,
    input.tool,
    input.ruleId,
    input.path,
    input.content,
    input.occurrence,
  ]);
  return createHash('sha256')
    .update(material, 'utf8')
    .digest('hex')
    .slice(0, FINDING_LIMITS.idLength);
}

// ---------------------------------------------------------------------------------------------
// Tags

/** `CWE-89`, `cwe-089`, or Semgrep's `CWE-89: Improper Neutralization...` → `CWE-89`. */
export function parseCweId(tag: string): string | undefined {
  const match = /^\s*CWE[-_ ]?(\d{1,6})\b/iu.exec(tag);
  const id = match?.[1] === undefined ? 0 : Number(match[1]);
  return id >= 1 ? `CWE-${id}` : undefined;
}

/** `A03:2021 - Injection` or `A1:2017-Injection` → `A03:2021` / `A01:2017`. */
export function parseOwaspId(tag: string): string | undefined {
  const match = /^\s*A(\d{1,2}):(\d{4})\b/iu.exec(tag);
  const [, item, year] = match ?? [];
  if (item === undefined || year === undefined || Number(item) < 1) return undefined;
  return `A${item.padStart(2, '0')}:${year}`;
}

const uniqueSorted = (values: Iterable<string>, compare?: (a: string, b: string) => number) =>
  [...new Set(values)].sort(compare);

const cweNumber = (id: string): number => Number(id.slice('CWE-'.length));

function normaliseCweTags(tags: readonly string[]): string[] {
  const ids = tags.map(parseCweId).filter((id) => id !== undefined);
  return uniqueSorted(ids, (a, b) => cweNumber(a) - cweNumber(b)).slice(0, FINDING_LIMITS.tagCount);
}

function normaliseOwaspTags(tags: readonly string[]): string[] {
  const ids = tags.map(parseOwaspId).filter((id) => id !== undefined);
  return uniqueSorted(ids).slice(0, FINDING_LIMITS.tagCount);
}

// ---------------------------------------------------------------------------------------------
// Text

/** Cut to at most `max` UTF-16 code units (what zod's `.max` counts), never inside a surrogate pair. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  if (/[\uD800-\uDBFF]$/u.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** Strip control characters (so ESC can't drive a terminal), collapse whitespace, cap length. */
function cleanTitle(text: string): string {
  const flat = text.replace(UNSAFE_TEXT_CHARS, '').replace(/\s+/gu, ' ').trim();
  return truncate(flat, FINDING_LIMITS.titleLength).trim();
}

function cleanMessage(text: string): string {
  const unixLines = text.replace(/\r\n?/gu, '\n');
  return truncate(unixLines.replace(UNSAFE_TEXT_CHARS, '').trim(), FINDING_LIMITS.messageLength);
}

// ---------------------------------------------------------------------------------------------
// Builder

interface FindingDraftFields {
  readonly ruleId: string;
  readonly title: string;
  readonly message: string;
  readonly scannerSeverity: Severity;
  readonly location: FindingLocation;
  /** Raw CWE tags in any common format; unrecognised tags are dropped, never the finding. */
  readonly cwe?: readonly string[];
  /** Raw OWASP Top 10 tags; unrecognised tags are dropped. */
  readonly owasp?: readonly string[];
  /** Defaults to false; the diff filter (task 1.8) sets it. */
  readonly inDiff?: boolean;
  readonly provenance: FindingProvenance;
}

/** What an adapter hands to `buildFindings`: a finding without its ID. */
export type FindingDraft =
  | (FindingDraftFields & {
      readonly category: 'sast';
      readonly tool: (typeof CATEGORY_TOOLS.sast)[number];
      /** The matched source text, used only for the fingerprint and never stored. */
      readonly snippet?: string;
    })
  | (FindingDraftFields & {
      readonly category: 'secret';
      readonly tool: (typeof CATEGORY_TOOLS.secret)[number];
      readonly secret: SecretInfo;
    })
  | (FindingDraftFields & {
      readonly category: 'dependency';
      readonly tool: (typeof CATEGORY_TOOLS.dependency)[number];
      readonly dependency: DependencyInfo;
    });

export interface RejectedDraft {
  /** Position of the draft in the input array. */
  readonly index: number;
  /** Field paths and problems. Never the offending values: they are untrusted and may be secret. */
  readonly issues: readonly string[];
}

export interface BuildFindingsResult {
  /** Valid findings, in input order. */
  readonly findings: Finding[];
  readonly rejected: RejectedDraft[];
}

const PLACEHOLDER_ID = '0'.repeat(FINDING_LIMITS.idLength);

function normaliseDraft(draft: FindingDraft): unknown {
  const common = {
    id: PLACEHOLDER_ID,
    tool: draft.tool,
    ruleId: draft.ruleId,
    title: cleanTitle(draft.title) || cleanTitle(draft.ruleId),
    message: cleanMessage(draft.message),
    scannerSeverity: draft.scannerSeverity,
    location: draft.location,
    cwe: normaliseCweTags(draft.cwe ?? []),
    owasp: normaliseOwaspTags(draft.owasp ?? []),
    inDiff: draft.inDiff ?? false,
    provenance: draft.provenance,
  };
  switch (draft.category) {
    case 'sast':
      return { ...common, category: draft.category };
    case 'secret':
      return { ...common, category: draft.category, secret: draft.secret };
    case 'dependency':
      return {
        ...common,
        category: draft.category,
        dependency: {
          ...draft.dependency,
          fixedVersions: uniqueSorted(draft.dependency.fixedVersions),
          advisoryIds: uniqueSorted(draft.dependency.advisoryIds),
        },
      };
  }
}

/**
 * What the fingerprint identifies, per category:
 * - sast: the normalised matched source text;
 * - secret: the secret's own digest prefix, so the raw secret (or a line containing it) never
 *   feeds an ID and an ID reveals nothing the redacted form doesn't;
 * - dependency: the package identity (ecosystem, name, version); the advisory is the rule ID.
 */
function fingerprintContent(finding: Finding, snippet: string | undefined): string {
  switch (finding.category) {
    case 'sast':
      return normaliseSnippet(snippet ?? '');
    case 'secret':
      return finding.secret.fingerprint;
    case 'dependency': {
      const { ecosystem, name, version } = finding.dependency;
      return JSON.stringify([ecosystem, name, version]);
    }
  }
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map(
    (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
  );
}

interface ValidEntry {
  readonly index: number;
  readonly finding: Finding;
  readonly content: string;
  occurrence: number;
}

/** Position order for numbering findings that share tool, rule, path and content. */
function byPosition(a: ValidEntry, b: ValidEntry): number {
  const la = a.finding.location;
  const lb = b.finding.location;
  const pa = a.finding.provenance;
  const pb = b.finding.provenance;
  return (
    la.startLine - lb.startLine ||
    (la.startColumn ?? 0) - (lb.startColumn ?? 0) ||
    la.endLine - lb.endLine ||
    (la.endColumn ?? 0) - (lb.endColumn ?? 0) ||
    pa.sarifRunIndex - pb.sarifRunIndex ||
    pa.sarifResultIndex - pb.sarifResultIndex ||
    a.index - b.index
  );
}

/**
 * Turn adapter drafts into validated findings with stable IDs.
 *
 * Text is cleaned and capped and tags are normalised, so a finding is never lost over its
 * metadata. A draft that still fails validation (an unsafe path, impossible line numbers) is
 * returned in `rejected` with the reasons, for the caller to count and report; it doesn't stop
 * the run or take an occurrence number from a valid finding.
 *
 * Findings with the same tool, rule, path and content (the same vulnerable line pasted twice)
 * are numbered in position order, so each gets its own ID.
 */
export function buildFindings(drafts: readonly FindingDraft[]): BuildFindingsResult {
  const valid: ValidEntry[] = [];
  const rejected: RejectedDraft[] = [];

  drafts.forEach((draft, index) => {
    const parsed = FindingSchema.safeParse(normaliseDraft(draft));
    if (!parsed.success) {
      rejected.push({ index, issues: formatIssues(parsed.error) });
      return;
    }
    const finding = parsed.data;
    const content = fingerprintContent(
      finding,
      draft.category === 'sast' ? draft.snippet : undefined,
    );
    valid.push({ index, finding, content, occurrence: 0 });
  });

  const groups = Map.groupBy(valid, ({ finding, content }) =>
    JSON.stringify([finding.tool, finding.ruleId, finding.location.path, content]),
  );
  for (const group of groups.values()) {
    group.sort(byPosition);
    group.forEach((entry, occurrence) => {
      entry.occurrence = occurrence;
    });
  }

  const findings = valid.map(({ finding, content, occurrence }) => ({
    ...finding,
    id: computeFingerprint({
      tool: finding.tool,
      ruleId: finding.ruleId,
      path: finding.location.path,
      content,
      occurrence,
    }),
  }));
  return { findings, rejected };
}
