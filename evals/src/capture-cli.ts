// `npm run eval:capture [-- <source id> | diffs ...]`: scan the fetched pinned sources and the
// hand-made diffs with codewarden's pipeline and write evals/dataset/captures/<id>.json (tasks
// 3.3a, 3.4). Without arguments, everything. Needs `npm run eval:fetch` first and the scanners
// (CODEWARDEN_SEMGREP_BIN, CODEWARDEN_GITLEAKS_BIN, CODEWARDEN_OSV_SCANNER_BIN). Local scanners
// only parse the code; nothing is installed or run. The findings are unlabelled candidates:
// Jagrat labels them (D38).
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  createLocalRunner,
  HOST_RULES_DIR,
  parseUnifiedDiff,
  scanDirectory,
  type ParsedDiff,
} from '@codewarden/core';
import { buildCapture, rulesDigest } from './capture.js';
import { SourcesFileSchema, type CaptureRoot } from './dataset.js';
import { DEFAULT_DATASET_DIR } from './load-dataset.js';

const bin = (name: string, fallback: string): string => process.env[name] ?? fallback;
const timeoutSeconds = Number(process.env.CODEWARDEN_SCAN_TIMEOUT_SECONDS ?? '900');
const runner = createLocalRunner({
  binaries: {
    semgrep: { command: bin('CODEWARDEN_SEMGREP_BIN', 'semgrep') },
    gitleaks: { command: bin('CODEWARDEN_GITLEAKS_BIN', 'gitleaks') },
    'osv-scanner': { command: bin('CODEWARDEN_OSV_SCANNER_BIN', 'osv-scanner') },
  },
  timeoutMs: timeoutSeconds * 1000,
});

const wanted = new Set(process.argv.slice(2));
const include = (key: string): boolean => wanted.size === 0 || wanted.has(key);
const sources = SourcesFileSchema.parse(
  JSON.parse(await readFile(join(DEFAULT_DATASET_DIR, 'sources.json'), 'utf8')),
);
const digest = await rulesDigest(HOST_RULES_DIR);
await mkdir(join(DEFAULT_DATASET_DIR, 'captures'), { recursive: true });

async function capture(root: CaptureRoot, dir: string, diff?: ParsedDiff): Promise<void> {
  const started = Date.now();
  const report = await scanDirectory({
    root: dir,
    runner,
    suppressions: 'ignore',
    ...(diff === undefined ? {} : { diff }),
  });
  const result = buildCapture({
    root,
    report,
    rulesDigest: digest,
    capturedAt: new Date().toISOString().slice(0, 10),
  });
  await writeFile(
    join(DEFAULT_DATASET_DIR, 'captures', `${result.id}.json`),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  const counts = new Map<string, number>();
  for (const finding of result.findings) {
    counts.set(finding.category, (counts.get(finding.category) ?? 0) + 1);
  }
  process.stdout.write(
    `${result.id}: ${String(result.findings.length)} findings (${[...counts]
      .map(([category, count]) => `${String(count)} ${category}`)
      .join(', ')}) in ${String(Math.round((Date.now() - started) / 1000))} s\n`,
  );
}

for (const source of sources.sources) {
  if (!include(source.id)) continue;
  await capture(
    { kind: 'pinned-app', source: source.id, commit: source.commit },
    resolve('.codewarden', 'eval-sources', source.id),
  );
}

if (include('diffs')) {
  const diffsDir = join(DEFAULT_DATASET_DIR, 'diffs');
  const names = (await readdir(diffsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    // The tree is the diff applied to an empty repository: every line is added, and the PR's
    // view (findings on added lines) is what the capture records.
    const diff = parseUnifiedDiff(await readFile(join(diffsDir, name, 'change.diff'), 'utf8'));
    await capture({ kind: 'diff', name }, join(diffsDir, name, 'tree'), diff);
  }
}
