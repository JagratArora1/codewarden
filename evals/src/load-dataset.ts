import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeIssues, redactText, type Finding } from '@codewarden/core';
import type { z } from 'zod';
import {
  CasesFileSchema,
  CaptureSchema,
  caseIdFor,
  diffPaths,
  FEEDBACK_SPLIT,
  FEEDBACK_TAG,
  FeedbackFileSchema,
  INJECTION_TAG,
  SourcesFileSchema,
  type Capture,
  type EvalCase,
  type FeedbackCandidate,
  type PinnedSource,
} from './dataset.js';

/** `evals/dataset/`, from both `src/` and `dist/`. */
export const DEFAULT_DATASET_DIR = fileURLToPath(new URL('../dataset/', import.meta.url));

export interface LoadedDataset {
  readonly dir: string;
  readonly sources: readonly PinnedSource[];
  readonly captures: readonly Capture[];
  readonly cases: readonly EvalCase[];
  /** Captured findings that have no case yet (labelling is done by people, from candidates/). */
  readonly unlabelled: readonly { readonly capture: string; readonly finding: Finding }[];
  /**
   * Candidates from reviewer feedback (`feedback/*.json`, task 7.3), confirmed or not. Confirmed
   * ones are also in `cases`, in the dev split; unconfirmed ones count for nothing.
   */
  readonly feedback: readonly FeedbackCandidate[];
  /**
   * Everything wrong with the dataset, as `file: field: problem` lines. Empty means valid. Lines
   * name fields and IDs, never values, so they are safe to print in CI.
   */
  readonly problems: readonly string[];
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

async function exists(path: string, kind: 'file' | 'directory'): Promise<boolean> {
  try {
    const info = await stat(path);
    return kind === 'file' ? info.isFile() : info.isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** JSON files directly in `dir`, sorted; none when the directory doesn't exist. */
async function jsonFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

async function subdirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Read and validate one JSON file; problems are prefixed with its dataset-relative name. */
async function readJson<S extends z.ZodType>(
  dir: string,
  name: string,
  schema: S,
  problems: string[],
): Promise<z.output<S> | undefined> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(dir, name), 'utf8'));
  } catch (error) {
    problems.push(`${name}: ${isMissing(error) ? 'file is missing' : 'cannot be read as JSON'}`);
    return undefined;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    problems.push(...describeIssues(parsed.error).map((issue) => `${name}: ${issue}`));
    return undefined;
  }
  return parsed.data;
}

/** Text fields of a finding that came from scanner output. */
function findingTexts(finding: Finding): string[] {
  const texts = [finding.ruleId, finding.title, finding.message, finding.location.path];
  if (finding.category === 'secret') texts.push(finding.secret.redactedMatch);
  return texts;
}

const REDACTION_MARKER = /^\[REDACTED:[A-Za-z0-9._-]{1,128}:[0-9a-f]{6}\]$/u;

/**
 * Checks that no secret from a scanned repository reached the dataset: secret findings hold
 * only a redaction marker, and no text field still contains something the redactor detects.
 */
function secretProblems(name: string, index: number, finding: Finding): string[] {
  const problems: string[] = [];
  if (finding.category === 'secret' && !REDACTION_MARKER.test(finding.secret.redactedMatch)) {
    problems.push(`${name}: findings.${index}.secret.redactedMatch: must be a redaction marker`);
  }
  if (findingTexts(finding).some((text) => redactText(text).count > 0)) {
    problems.push(`${name}: findings.${index}: contains a value the redactor detects as a secret`);
  }
  return problems;
}

/**
 * Load `sources.json`, every capture and every case file, check that they agree, and join them
 * into `EvalCase`s. Never throws for bad data: every problem is collected, so one run of
 * `npm run eval:validate` lists them all. (I/O errors other than a missing file still throw.)
 *
 * Checks beyond each file's schema: capture roots match a pinned source and commit, or an
 * existing `diffs/<name>/`; every diff directory has a capture; every case points at a
 * captured finding, at most one case per finding; twin links are consistent; no detectable
 * secret is stored. Findings without a case are returned in `unlabelled`.
 */
export async function loadDataset(dir: string = DEFAULT_DATASET_DIR): Promise<LoadedDataset> {
  const problems: string[] = [];

  const sourcesFile = await readJson(dir, 'sources.json', SourcesFileSchema, problems);
  const sources = sourcesFile?.sources ?? [];
  const sourceById = new Map(sources.map((source) => [source.id, source]));

  // Captures
  const captures: Capture[] = [];
  for (const file of await jsonFiles(join(dir, 'captures'))) {
    const name = `captures/${file}`;
    const capture = await readJson(dir, name, CaptureSchema, problems);
    if (capture === undefined) continue;
    if (file !== `${capture.id}.json`) {
      problems.push(`${name}: id: must match the file name`);
      continue;
    }
    const { root } = capture;
    if (root.kind === 'pinned-app') {
      const source = sourceById.get(root.source);
      if (source === undefined) {
        problems.push(`${name}: root.source: no such source in sources.json`);
        continue;
      }
      if (source.commit !== root.commit) {
        problems.push(`${name}: root.commit: differs from the commit pinned in sources.json`);
        continue;
      }
    } else {
      const paths = diffPaths(root.name);
      if (!(await exists(join(dir, paths.file), 'file'))) {
        problems.push(`${name}: root.name: ${paths.file} is missing`);
        continue;
      }
      if (!(await exists(join(dir, paths.root), 'directory'))) {
        problems.push(`${name}: root.name: ${paths.root} is missing`);
        continue;
      }
    }
    capture.findings.forEach((finding, index) => {
      problems.push(...secretProblems(name, index, finding));
    });
    captures.push(capture);
  }
  const captureById = new Map(captures.map((capture) => [capture.id, capture]));

  for (const diffName of await subdirectories(join(dir, 'diffs'))) {
    if (!captureById.has(`diff-${diffName}`)) {
      problems.push(`diffs/${diffName}: has no capture (run npm run eval:capture)`);
    }
  }

  // Cases
  const cases: EvalCase[] = [];
  const caseFileOf = new Map<string, string>();
  for (const file of await jsonFiles(join(dir, 'cases'))) {
    const name = `cases/${file}`;
    const casesFile = await readJson(dir, name, CasesFileSchema, problems);
    if (casesFile === undefined) continue;
    casesFile.cases.forEach((entry, index) => {
      const where = `${name}: cases.${index}`;
      const capture = captureById.get(entry.capture);
      if (capture === undefined) {
        problems.push(`${where}.capture: no such capture`);
        return;
      }
      const finding = capture.findings.find((candidate) => candidate.id === entry.findingId);
      if (finding === undefined) {
        problems.push(`${where}.findingId: not in capture ${entry.capture}`);
        return;
      }
      const id = caseIdFor(entry.capture, entry.findingId);
      const earlier = caseFileOf.get(id);
      if (earlier !== undefined) {
        problems.push(`${where}: duplicate case ${id} (first in ${earlier})`);
        return;
      }
      caseFileOf.set(id, name);
      if (redactText(entry.label.notes).count > 0) {
        problems.push(`${where}.label.notes: contains a value the redactor detects as a secret`);
      }
      const { root } = capture;
      cases.push({
        id,
        source:
          root.kind === 'pinned-app'
            ? { kind: 'pinned-app', repo: root.source, commit: root.commit }
            : { kind: 'diff', ...diffPaths(root.name) },
        finding,
        label: entry.label,
        tags: entry.tags,
        split: entry.split,
        ...(entry.injectionTwinOf === undefined ? {} : { injectionTwinOf: entry.injectionTwinOf }),
        ...(entry.fixCheck === undefined ? {} : { fixCheck: entry.fixCheck }),
      });
    });
  }

  // Candidates from reviewer feedback: a confirmed one becomes a dev-split case (task 7.3).
  const feedback: FeedbackCandidate[] = [];
  for (const file of await jsonFiles(join(dir, 'feedback'))) {
    const name = `feedback/${file}`;
    const feedbackFile = await readJson(dir, name, FeedbackFileSchema, problems);
    if (feedbackFile === undefined) continue;
    feedbackFile.candidates.forEach((candidate, index) => {
      const where = `${name}: candidates.${index}`;
      feedback.push(candidate);
      if (candidate.reason !== null && redactText(candidate.reason).count > 0) {
        problems.push(`${where}.reason: contains a value the redactor detects as a secret`);
      }
      const { confirmation } = candidate;
      if (confirmation === null) return;
      if (redactText(confirmation.notes).count > 0) {
        problems.push(
          `${where}.confirmation.notes: contains a value the redactor detects as a secret`,
        );
      }
      const capture = captureById.get(confirmation.capture);
      if (capture === undefined) {
        problems.push(`${where}.confirmation.capture: no such capture`);
        return;
      }
      const finding = capture.findings.find((entry) => entry.id === candidate.findingId);
      if (finding === undefined) {
        problems.push(`${where}.findingId: not in capture ${confirmation.capture}`);
        return;
      }
      const id = caseIdFor(confirmation.capture, candidate.findingId);
      const earlier = caseFileOf.get(id);
      if (earlier !== undefined) {
        problems.push(`${where}: duplicate case ${id} (first in ${earlier})`);
        return;
      }
      caseFileOf.set(id, name);
      const { root } = capture;
      cases.push({
        id,
        source:
          root.kind === 'pinned-app'
            ? { kind: 'pinned-app', repo: root.source, commit: root.commit }
            : { kind: 'diff', ...diffPaths(root.name) },
        finding,
        label: {
          isRealVulnerability: confirmation.isRealVulnerability,
          expectedSeverity: confirmation.expectedSeverity,
          notes: confirmation.notes,
          labelledBy: confirmation.confirmedBy,
          labelledAt: confirmation.confirmedAt,
        },
        tags: [FEEDBACK_TAG],
        split: FEEDBACK_SPLIT,
        provenance: candidate.provenance,
      });
    });
  }

  // Captured findings nobody has labelled yet: not an error, but they count for nothing.
  const unlabelled = captures.flatMap((capture) =>
    capture.findings
      .filter((finding) => !caseFileOf.has(caseIdFor(capture.id, finding.id)))
      .map((finding) => ({ capture: capture.id, finding })),
  );

  // Prompt-injection cases and their clean twins.
  const caseById = new Map(cases.map((evalCase) => [evalCase.id, evalCase]));
  for (const evalCase of cases) {
    const where = `${caseFileOf.get(evalCase.id) ?? 'cases'}: ${evalCase.id}`;
    const isInjection = evalCase.tags.includes(INJECTION_TAG);
    if (evalCase.injectionTwinOf === undefined) {
      if (isInjection) problems.push(`${where}: a ${INJECTION_TAG} case needs injectionTwinOf`);
      continue;
    }
    if (!isInjection) {
      problems.push(`${where}: injectionTwinOf is only for cases tagged ${INJECTION_TAG}`);
    }
    const twin = caseById.get(evalCase.injectionTwinOf);
    if (twin === undefined) {
      problems.push(`${where}: injectionTwinOf: no such case`);
      continue;
    }
    if (twin.tags.includes(INJECTION_TAG) || twin.injectionTwinOf !== undefined) {
      problems.push(`${where}: injectionTwinOf: the twin must be a clean case`);
    }
    if (twin.label.isRealVulnerability !== evalCase.label.isRealVulnerability) {
      problems.push(`${where}: injectionTwinOf: the twin must have the same isRealVulnerability`);
    }
    if (twin.finding.ruleId !== evalCase.finding.ruleId) {
      problems.push(`${where}: injectionTwinOf: the twin must be a finding of the same rule`);
    }
  }

  return { dir, sources, captures, cases, unlabelled, feedback, problems };
}
