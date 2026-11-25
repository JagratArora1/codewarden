import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { SCANNER_TOOLS, type ScanReport } from '@codewarden/core';
import {
  CaptureSchema,
  DATASET_SCHEMA_VERSION,
  type Capture,
  type CaptureRoot,
} from './dataset.js';

/**
 * Captures (task 3.3a): what codewarden's scan pipeline reported for one scan root, with the
 * scanner versions and a digest of the rules, so a label always refers to the exact findings
 * and rules it was made against. Captures hold unlabelled candidates; labels live in cases/.
 */

/** sha256 over every rule file's relative path and contents (line endings normalised), sorted. */
export async function rulesDigest(dir: string): Promise<string> {
  const files: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  await walk(dir);
  const hash = createHash('sha256');
  for (const file of files.map((path) => relative(dir, path).split(sep).join('/')).sort()) {
    const content = (await readFile(join(dir, ...file.split('/')), 'utf8')).replace(/\r\n/gu, '\n');
    hash.update(JSON.stringify([file, content]));
  }
  return hash.digest('hex');
}

export class IncompleteCaptureError extends Error {
  constructor(failed: readonly string[]) {
    super(`a scanner failed, so the capture would be incomplete: ${failed.join(', ')}`);
    this.name = 'IncompleteCaptureError';
  }
}

/** A validated capture from a complete scan report. An incomplete scan is never captured. */
export function buildCapture(input: {
  readonly root: CaptureRoot;
  readonly report: ScanReport;
  readonly rulesDigest: string;
  readonly capturedAt: string;
}): Capture {
  const { report } = input;
  if (!report.complete) {
    throw new IncompleteCaptureError(
      report.scanners.filter((scanner) => scanner.status !== 'ok').map((scanner) => scanner.tool),
    );
  }
  const versions = new Map(report.scanners.map((scanner) => [scanner.tool, scanner.version]));
  return CaptureSchema.parse({
    schemaVersion: DATASET_SCHEMA_VERSION,
    id: input.root.kind === 'pinned-app' ? input.root.source : `diff-${input.root.name}`,
    root: input.root,
    capturedAt: input.capturedAt,
    rulesDigest: input.rulesDigest,
    scanners: SCANNER_TOOLS.map((tool) => ({ tool, version: versions.get(tool) ?? 'unknown' })),
    findings: report.findings,
  });
}
