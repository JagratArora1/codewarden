import { z } from 'zod';
import { parseUnifiedDiff } from '../diff.js';
import type { Finding } from '../finding.js';
import { redactText } from '../redaction.js';
import { compareSeverity, SeveritySchema, type Severity } from '../severity.js';
import { toPlainText, toSingleLine } from '../text.js';

/**
 * The triage verdict (ARCHITECTURE §4.2): what Claude returns for one finding, and the policy
 * that code (not the prompt) applies to it before anyone sees it.
 */

export const VERDICTS = ['true_positive', 'false_positive', 'needs_human'] as const;
export type VerdictKind = (typeof VERDICTS)[number];
export const EXPLOITABILITY = ['exploitable', 'conditional', 'not_exploitable', 'unknown'] as const;
export type Exploitability = (typeof EXPLOITABILITY)[number];
/** Coarse on purpose: LLM probabilities are poorly calibrated. */
export const CONFIDENCE_LEVELS = ['low', 'medium', 'high'] as const;
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];

export const VERDICT_LIMITS = {
  reasoningLength: 1200,
  attackScenarioLength: 600,
  fixSummaryLength: 300,
  /** Larger patches are dropped, not truncated: a cut patch no longer applies. */
  patchLength: 10_000,
  /** A patch's hunks must stay within this many lines of the finding. */
  patchWindowLines: 20,
} as const;

/**
 * The structured-output schema sent to the API (via `zodOutputFormat`). Structure and enums
 * only: structured outputs enforce types, enums and required keys but not string lengths, which
 * the SDK would check client-side and fail the whole response over. Lengths are capped by
 * `applyTriagePolicy` instead. Optional parts are nullable but required, the most portable form.
 */
export const TriageVerdictWireSchema = z.strictObject({
  verdict: z
    .enum(VERDICTS)
    .describe(
      'true_positive: a real, reachable vulnerability. false_positive: not a vulnerability in this code. needs_human: the context given is not enough to decide.',
    ),
  severity: SeveritySchema.describe('Severity in this code, which may differ from the scanner’s.'),
  exploitability: z.enum(EXPLOITABILITY),
  confidence: z.enum(CONFIDENCE_LEVELS),
  reasoning: z
    .string()
    .describe('Why, in plain text (no Markdown, links or HTML), at most 1,200 characters.'),
  attackScenario: z
    .string()
    .nullable()
    .describe('How an attacker would exploit it, at most 600 characters; null if not exploitable.'),
  fix: z
    .strictObject({
      summary: z.string().describe('One sentence, at most 300 characters.'),
      patch: z
        .string()
        .describe('A unified diff that changes only the finding’s file, near the finding.'),
    })
    .nullable()
    .describe('The smallest fix; null for a false positive or when no safe fix is clear.'),
});
export type TriageVerdictWire = z.infer<typeof TriageVerdictWireSchema>;

/** A verdict after policy: text cleaned and capped, optional parts absent rather than null. */
export interface TriageVerdict {
  readonly verdict: VerdictKind;
  readonly severity: Severity;
  readonly exploitability: Exploitability;
  readonly confidence: Confidence;
  readonly reasoning: string;
  readonly attackScenario: string | undefined;
  readonly fix: { readonly summary: string; readonly patch: string } | undefined;
}

export interface TriageOutcome {
  readonly verdict: TriageVerdict;
  /** `collapsed` puts a false positive in the review's collapsed section; it is never deleted. */
  readonly visibility: 'shown' | 'collapsed';
  /** The model said false positive, but a secret or scanner-critical finding stays shown. */
  readonly dismissalOverridden: boolean;
  /** What the policy changed, without any of the model's text (safe to log). */
  readonly policyNotes: readonly string[];
}

/** Secret findings and scanner-critical findings can never be dismissed by the model. */
export function isUndismissable(finding: Finding): boolean {
  return finding.category === 'secret' || finding.scannerSeverity === 'critical';
}

const cleanText = (text: string, max: number): string => toPlainText(redactText(text).text, max);

/** Why a proposed patch can't be shown, or undefined when it is acceptable. */
export function patchProblem(patch: string, finding: Finding): string | undefined {
  if (patch.length > VERDICT_LIMITS.patchLength) return 'patch is too long';
  const parsed = parseUnifiedDiff(patch);
  const [file, ...others] = parsed.files;
  if (parsed.problems.length > 0 || file === undefined) return 'patch does not parse';
  if (others.length > 0) return 'patch changes more than one file';
  if (file.status !== 'modified' || file.binary)
    return 'patch does not modify an existing text file';
  if (file.newPath !== finding.location.path || file.oldPath !== finding.location.path) {
    return 'patch changes a different file';
  }
  if (file.hunks.length === 0) return 'patch has no changes';
  const from = finding.location.startLine - VERDICT_LIMITS.patchWindowLines;
  const to = finding.location.endLine + VERDICT_LIMITS.patchWindowLines;
  const inWindow = file.hunks.every(
    (hunk) => hunk.oldStart >= from && hunk.oldStart + Math.max(hunk.oldLines, 1) - 1 <= to,
  );
  return inWindow ? undefined : 'patch changes lines far from the finding';
}

/**
 * Apply codewarden's policy to a schema-valid verdict for `finding`:
 * - text is redacted, stripped of control characters and capped (never rejected for length);
 * - a fix is kept only if its patch parses, modifies only the finding's file, and stays within
 *   ±20 lines of the finding (ARCHITECTURE §4.2); a fix on a false positive is dropped;
 * - secret and scanner-critical findings can't be dismissed: a false positive stays shown, and
 *   the severity can't be lowered below the scanner's (that would be a dismissal in disguise).
 */
export function applyTriagePolicy(finding: Finding, wire: TriageVerdictWire): TriageOutcome {
  const notes: string[] = [];
  let fix: TriageVerdict['fix'];
  if (wire.fix !== null) {
    const problem =
      wire.verdict === 'false_positive'
        ? 'a false positive needs no fix'
        : patchProblem(wire.fix.patch, finding);
    if (problem === undefined) {
      fix = {
        summary: toSingleLine(redactText(wire.fix.summary).text, VERDICT_LIMITS.fixSummaryLength),
        patch: wire.fix.patch,
      };
    } else {
      notes.push(`fix dropped: ${problem}`);
    }
  }

  const undismissable = isUndismissable(finding);
  let severity = wire.severity;
  if (undismissable && compareSeverity(severity, finding.scannerSeverity) < 0) {
    severity = finding.scannerSeverity;
    notes.push('severity raised to the scanner severity: this finding cannot be downgraded');
  }
  const dismissalOverridden = undismissable && wire.verdict === 'false_positive';
  if (dismissalOverridden)
    notes.push('false positive kept visible: this finding cannot be dismissed');

  const attackScenario =
    wire.attackScenario === null
      ? undefined
      : cleanText(wire.attackScenario, VERDICT_LIMITS.attackScenarioLength) || undefined;
  return {
    verdict: {
      verdict: wire.verdict,
      severity,
      exploitability: wire.exploitability,
      confidence: wire.confidence,
      reasoning: cleanText(wire.reasoning, VERDICT_LIMITS.reasoningLength),
      attackScenario,
      fix,
    },
    visibility: wire.verdict === 'false_positive' && !dismissalOverridden ? 'collapsed' : 'shown',
    dismissalOverridden,
    policyNotes: notes,
  };
}
