// `npm run eval:capture [-- <source id> ...]`: scan the fetched pinned sources with codewarden's
// pipeline and write evals/dataset/captures/<id>.json (task 3.3a). Needs `npm run eval:fetch`
// first and the scanners (CODEWARDEN_SEMGREP_BIN, CODEWARDEN_GITLEAKS_BIN,
// CODEWARDEN_OSV_SCANNER_BIN). Local scanners only parse the code; nothing is installed or run.
// The findings are unlabelled candidates: Jagrat labels them (D38).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createLocalRunner, HOST_RULES_DIR, scanDirectory } from '@codewarden/core';
import { buildCapture, rulesDigest } from './capture.js';
import { SourcesFileSchema } from './dataset.js';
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
const sources = SourcesFileSchema.parse(
  JSON.parse(await readFile(join(DEFAULT_DATASET_DIR, 'sources.json'), 'utf8')),
);
const digest = await rulesDigest(HOST_RULES_DIR);
await mkdir(join(DEFAULT_DATASET_DIR, 'captures'), { recursive: true });

for (const source of sources.sources) {
  if (wanted.size > 0 && !wanted.has(source.id)) continue;
  const started = Date.now();
  const report = await scanDirectory({
    root: resolve('.codewarden', 'eval-sources', source.id),
    runner,
    suppressions: 'ignore',
  });
  const capture = buildCapture({
    root: { kind: 'pinned-app', source: source.id, commit: source.commit },
    report,
    rulesDigest: digest,
    capturedAt: new Date().toISOString().slice(0, 10),
  });
  await writeFile(
    join(DEFAULT_DATASET_DIR, 'captures', `${capture.id}.json`),
    `${JSON.stringify(capture, null, 2)}\n`,
  );
  const counts = new Map<string, number>();
  for (const finding of capture.findings) {
    counts.set(finding.category, (counts.get(finding.category) ?? 0) + 1);
  }
  process.stdout.write(
    `${source.id}: ${String(capture.findings.length)} findings (${[...counts]
      .map(([category, count]) => `${String(count)} ${category}`)
      .join(', ')}) in ${String(Math.round((Date.now() - started) / 1000))} s\n`,
  );
}
