import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFindings, type Finding, type FindingDraft } from '@codewarden/core';
import {
  DATASET_SCHEMA_VERSION,
  DRAFT_LABELLER,
  type CaseEntry,
  type Capture,
  type CaptureRoot,
  type PinnedSource,
} from '../dataset.js';

/** Test helpers that write small, valid datasets to a temporary directory. */

export const COMMIT_A = 'a'.repeat(40);
export const RULES_DIGEST = 'f'.repeat(64);

export function pinnedSource(overrides: Partial<PinnedSource> = {}): PinnedSource {
  return {
    id: 'demo-app',
    name: 'Demo app',
    repository: 'https://github.com/example/demo-app.git',
    commit: COMMIT_A,
    ref: 'v1.0.0',
    committedAt: '2026-11-01',
    license: 'MIT',
    reason: 'The latest release.',
    stripCommentMarkers: [],
    ...overrides,
  };
}

const PROVENANCE = { runIndex: 0, resultIndex: 0, scannerVersion: '1.184.0' };

export function sastDraft(path: string, line: number, snippet: string): FindingDraft {
  return {
    category: 'sast',
    tool: 'semgrep',
    ruleId: 'codewarden.javascript.sql-injection',
    title: 'Request input reaches the text of a SQL query.',
    message: 'Request input reaches the text of a SQL query.',
    scannerSeverity: 'high',
    location: { path, startLine: line, endLine: line },
    cwe: ['CWE-89'],
    owasp: ['A03:2021'],
    provenance: PROVENANCE,
    snippet,
  };
}

export function secretDraft(path: string, line: number, digest: string): FindingDraft {
  return {
    category: 'secret',
    tool: 'gitleaks',
    ruleId: 'generic-api-key',
    title: 'Generic API Key',
    message: 'generic-api-key has detected a secret',
    scannerSeverity: 'high',
    location: { path, startLine: line, endLine: line },
    cwe: ['CWE-798'],
    provenance: PROVENANCE,
    secret: { redactedMatch: `[REDACTED:generic-api-key:${digest}]`, fingerprint: digest },
  };
}

/** The value, or a thrown error when a test fixture is missing it. */
export function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('test fixture value is missing');
  return value;
}

export type SecretFinding = Extract<Finding, { category: 'secret' }>;

/** One secret finding, typed as such. */
export function secretFinding(draft: FindingDraft): SecretFinding {
  const finding = present(findingsFrom([draft])[0]);
  if (finding.category !== 'secret') throw new Error('expected a secret finding');
  return finding;
}

export function findingsFrom(drafts: readonly FindingDraft[]): Finding[] {
  const { findings, rejected } = buildFindings(drafts);
  if (rejected.length > 0) throw new Error('test drafts must be valid');
  return findings;
}

export function capture(root: CaptureRoot, findings: readonly Finding[]): Capture {
  return {
    schemaVersion: DATASET_SCHEMA_VERSION,
    id: root.kind === 'pinned-app' ? root.source : `diff-${root.name}`,
    root,
    capturedAt: '2026-11-24',
    rulesDigest: RULES_DIGEST,
    scanners: [
      { tool: 'semgrep', version: '1.184.0' },
      { tool: 'gitleaks', version: '8.30.1' },
      { tool: 'osv-scanner', version: '2.7.0' },
    ],
    findings: [...findings],
  };
}

export function caseEntry(
  captureId: string,
  finding: Finding,
  overrides: Partial<CaseEntry> = {},
): CaseEntry {
  return {
    capture: captureId,
    findingId: finding.id,
    label: {
      isRealVulnerability: true,
      expectedSeverity: 'high',
      notes: 'Request input reaches the query text.',
      labelledBy: DRAFT_LABELLER,
      labelledAt: '2026-11-24',
      review: { status: 'draft' },
    },
    tags: ['cwe-89'],
    split: 'test',
    ...overrides,
  };
}

export interface DatasetFiles {
  readonly sources?: readonly PinnedSource[];
  readonly captures?: readonly Capture[];
  /** File name (without `cases/`) → entries. */
  readonly cases?: Readonly<Record<string, readonly CaseEntry[]>>;
  /** Diff names whose `change.diff` and `tree/` should exist. */
  readonly diffs?: readonly string[];
  /** Raw files to write, path → content (overrides the above). */
  readonly raw?: Readonly<Record<string, string>>;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

async function put(dir: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, path)), { recursive: true });
  await writeFile(join(dir, path), content, 'utf8');
}

/** Write a dataset to a new temporary directory and return its path. */
export async function writeDataset(files: DatasetFiles): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'codewarden-dataset-'));
  await put(
    dir,
    'sources.json',
    json({ schemaVersion: DATASET_SCHEMA_VERSION, sources: files.sources ?? [pinnedSource()] }),
  );
  for (const item of files.captures ?? []) await put(dir, `captures/${item.id}.json`, json(item));
  for (const [name, cases] of Object.entries(files.cases ?? {})) {
    await put(
      dir,
      `cases/${name}`,
      json({ schemaVersion: DATASET_SCHEMA_VERSION, description: 'Test cases.', cases }),
    );
  }
  for (const name of files.diffs ?? []) {
    await put(dir, `diffs/${name}/change.diff`, '');
    await put(dir, `diffs/${name}/tree/app.js`, '');
  }
  for (const [path, content] of Object.entries(files.raw ?? {})) await put(dir, path, content);
  return dir;
}
