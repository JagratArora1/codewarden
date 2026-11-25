import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  FindingSchema,
  parseUnifiedDiff,
  scanDirectory,
  type KnownSecret,
  type ScannerRunner,
} from '@codewarden/core';
import type { ReviewRequest } from '@codewarden/github-app';
import { diffWorkspace, type GitRunner } from './checkout.js';
import { WORKSPACE_LAYOUT, type ScanResult } from './review-contract.js';

/**
 * Scan activity (task 4.6). Findings and secrets are written inside the workspace, which the
 * workflow deletes at the end, and the workflow carries only `reportId` and counts (D50).
 */

export const REPORT_FILE = 'report.json';
const SECRETS_FILE = 'secrets.json';

/** A runner for one host directory, and that directory as the runner's scanners see it. */
export interface ScanTarget {
  readonly runner: ScannerRunner;
  /** The host directory for local scanners; `/src` in the Docker sandbox, which mounts it there. */
  readonly root: string;
}

export interface ScanDeps {
  /** The Docker runner mounts exactly the directory it scans, so each directory gets its own. */
  readonly scannerFor: (dir: string) => ScanTarget;
  readonly gitTimeoutMs: number;
  readonly git?: GitRunner;
}

const LineRangeSchema = z.object({ start: z.number().int(), end: z.number().int() }).strict();

const StoredReportSchema = z
  .object({
    findings: z.array(FindingSchema),
    complete: z.boolean(),
    failedScanners: z.array(z.string()),
    changedFiles: z.array(
      z.object({ path: z.string(), addedLines: z.array(LineRangeSchema) }).strict(),
    ),
    diffProblems: z.array(z.string()),
  })
  .strict();
export type StoredReport = z.infer<typeof StoredReportSchema>;

const KnownSecretsSchema = z.array(z.object({ ruleId: z.string(), value: z.string() }).strict());

/** A report reference that isn't this activity's own file; never retried. */
export class ReportMissingError extends Error {
  constructor() {
    super('the scan report is missing or unreadable');
    this.name = 'ReportMissingError';
  }
}

/**
 * Scans the PR's head, keeping findings on its added lines, and drops dependency findings that
 * the base commit already has (D30): a vulnerable package the PR didn't bring isn't its finding.
 * A scanner that failed on either side makes the report incomplete.
 */
export async function scanPullRequest(
  input: {
    readonly request: ReviewRequest;
    readonly workspace: string;
    readonly diffBase: string;
  },
  deps: ScanDeps,
): Promise<ScanResult> {
  const { request, workspace } = input;
  const head = join(workspace, WORKSPACE_LAYOUT.head);
  const base = join(workspace, WORKSPACE_LAYOUT.base);
  const diff = parseUnifiedDiff(
    await diffWorkspace(workspace, input.diffBase, request.headSha, {
      timeoutMs: deps.gitTimeoutMs,
      ...(deps.git === undefined ? {} : { git: deps.git }),
    }),
  );
  const headTarget = deps.scannerFor(head);
  const baseTarget = deps.scannerFor(base);
  const [atHead, atBase] = await Promise.all([
    scanDirectory({ ...headTarget, diff, suppressions: 'ignore' }),
    scanDirectory({
      ...baseTarget,
      tools: ['osv-scanner'],
      suppressions: 'ignore',
    }),
  ]);
  const atBaseAlready = new Set(atBase.findings.map((finding) => finding.id));
  const findings = atHead.findings.filter(
    (finding) => finding.category !== 'dependency' || !atBaseAlready.has(finding.id),
  );
  const failedScanners = [
    ...atHead.scanners.filter((s) => s.status === 'failed').map((s) => s.tool),
    ...atBase.scanners.filter((s) => s.status === 'failed').map((s) => `${s.tool} (base)`),
  ];
  const report: StoredReport = {
    findings: [...findings],
    complete: atHead.complete && atBase.complete,
    failedScanners,
    changedFiles: diff.files.flatMap((file) =>
      file.newPath === undefined ? [] : [{ path: file.newPath, addedLines: [...file.addedLines] }],
    ),
    diffProblems: [...atHead.diffProblems],
  };
  await writeFile(join(workspace, REPORT_FILE), JSON.stringify(report), 'utf8');
  // Raw values, for redacting code windows before triage. They are already in the checkout
  // next to this file, and both are deleted with the workspace.
  await writeFile(join(workspace, SECRETS_FILE), JSON.stringify(atHead.knownSecrets), {
    encoding: 'utf8',
    mode: 0o600,
  });
  return {
    reportId: REPORT_FILE,
    findingCount: findings.length,
    complete: report.complete,
    failedScanners,
  };
}

/** Reads a report written by `scanPullRequest`, validated, with its secrets. */
export async function readStoredReport(
  workspace: string,
  reportId: string,
): Promise<{ readonly report: StoredReport; readonly secrets: readonly KnownSecret[] }> {
  if (reportId !== REPORT_FILE) throw new ReportMissingError();
  try {
    const report = StoredReportSchema.parse(
      JSON.parse(await readFile(join(workspace, REPORT_FILE), 'utf8')),
    );
    const secrets = KnownSecretsSchema.parse(
      JSON.parse(await readFile(join(workspace, SECRETS_FILE), 'utf8')),
    );
    return { report, secrets };
  } catch {
    throw new ReportMissingError();
  }
}
