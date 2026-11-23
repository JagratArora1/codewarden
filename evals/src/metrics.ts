/**
 * Triage metrics. The positive class is "this scanner finding is a real vulnerability".
 * - Precision: of the findings codewarden kept as real, how many were real (noise control).
 * - Recall: of the real findings, how many codewarden kept (missed vulnerabilities cost most).
 * Ratios with an empty denominator are reported as null, never as 0 or 1, so an empty
 * slice of the dataset cannot masquerade as a perfect or a failing score.
 */

export interface LabelledVerdict {
  /** Ground truth from the dataset label. */
  readonly actual: boolean;
  /** What the triage step decided. */
  readonly predicted: boolean;
}

export interface ConfusionMatrix {
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly trueNegatives: number;
  readonly falseNegatives: number;
}

export interface TriageScores {
  readonly precision: number | null;
  readonly recall: number | null;
  readonly f1: number | null;
  readonly support: number;
}

export function confusionMatrix(verdicts: readonly LabelledVerdict[]): ConfusionMatrix {
  let truePositives = 0;
  let falsePositives = 0;
  let trueNegatives = 0;
  let falseNegatives = 0;
  for (const { actual, predicted } of verdicts) {
    if (predicted && actual) truePositives += 1;
    else if (predicted && !actual) falsePositives += 1;
    else if (!predicted && !actual) trueNegatives += 1;
    else falseNegatives += 1;
  }
  return { truePositives, falsePositives, trueNegatives, falseNegatives };
}

const ratio = (numerator: number, denominator: number): number | null =>
  denominator === 0 ? null : numerator / denominator;

export function scoreTriage(verdicts: readonly LabelledVerdict[]): TriageScores {
  const m = confusionMatrix(verdicts);
  const precision = ratio(m.truePositives, m.truePositives + m.falsePositives);
  const recall = ratio(m.truePositives, m.truePositives + m.falseNegatives);
  const f1 =
    precision === null || recall === null
      ? null
      : precision + recall === 0
        ? 0
        : (2 * precision * recall) / (precision + recall);
  return { precision, recall, f1, support: verdicts.length };
}
