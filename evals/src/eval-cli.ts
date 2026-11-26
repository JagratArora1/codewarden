// `npm run eval [-- --live [--record]] [--model <id>] [--effort <level>] [--label <name>]`
// (task 3.5). Replay (default) answers from evals/recordings and fails on a missing recording;
// --live calls the API (paid; needs ANTHROPIC_API_KEY) and --record saves its responses. Only
// labels a person wrote or reviewed are scored. Results go to evals/results/<time>-<label>.json.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import {
  createMessageFromEnvironment,
  EFFORT_LEVELS,
  hasAnthropicCredentials,
  loadCoreConfig,
  createLocalRunner,
  type CreateMessage,
} from '@codewarden/core';
import { isPublishable } from './dataset.js';
import { DEFAULT_DATASET_DIR, loadDataset } from './load-dataset.js';
import { createRecordingStore, recordingCreate, replayingCreate } from './recordings.js';
import { buildReport, renderMarkdown } from './report.js';
import { runEval } from './runner.js';

const { values } = parseArgs({
  options: {
    live: { type: 'boolean', default: false },
    record: { type: 'boolean', default: false },
    model: { type: 'string' },
    effort: { type: 'string' },
    label: { type: 'string', default: 'run' },
  },
  strict: true,
});

const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const pct = (value: number | null): string =>
  value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;

async function main(): Promise<number> {
  const core = loadCoreConfig();
  const model = values.model ?? core.triage.model;
  const effort = z.enum(EFFORT_LEVELS).parse(values.effort ?? core.triage.effort);
  const label = z
    .string()
    .regex(/^[a-z0-9-]{1,40}$/u, '--label must be lowercase letters, digits and hyphens')
    .parse(values.label);

  const dataset = await loadDataset(DEFAULT_DATASET_DIR);
  if (dataset.problems.length > 0) {
    print(
      `The dataset has ${String(dataset.problems.length)} problem(s); run npm run eval:validate.`,
    );
    return 1;
  }
  const cases = dataset.cases.filter((evalCase) => isPublishable(evalCase.label));
  if (cases.length === 0) {
    print(
      `No labelled cases yet (${String(dataset.unlabelled.length)} captured findings wait for labels; D38; ` +
        `${String(dataset.feedback.filter((c) => c.confirmation === null).length)} feedback candidates wait for confirmation): nothing to score.`,
    );
    return 0;
  }

  const store = createRecordingStore(resolve('evals', 'recordings'));
  let create: CreateMessage;
  if (values.live) {
    if (!hasAnthropicCredentials(process.env)) {
      print('--live needs ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN).');
      return 2;
    }
    const live = createMessageFromEnvironment();
    create = values.record ? recordingCreate(store, live) : live;
  } else {
    create = replayingCreate(store);
  }

  const run = await runEval({
    cases,
    create,
    model,
    effort,
    datasetDir: DEFAULT_DATASET_DIR,
    sourcesRoot: resolve('.codewarden', 'eval-sources'),
    // `scanner-clears` fix checks re-run the finding's scanner on the patched file (task 3.7).
    fixRunner: createLocalRunner({
      binaries: {
        semgrep: { command: process.env.CODEWARDEN_SEMGREP_BIN ?? 'semgrep' },
        gitleaks: { command: process.env.CODEWARDEN_GITLEAKS_BIN ?? 'gitleaks' },
        'osv-scanner': { command: process.env.CODEWARDEN_OSV_SCANNER_BIN ?? 'osv-scanner' },
      },
      timeoutMs: 300_000,
    }),
  });
  const generatedAt = new Date().toISOString();
  const report = buildReport(run, cases, {
    mode: values.live ? 'live' : 'replay',
    generatedAt,
    feedback: dataset.feedback,
  });
  const base = join('evals', 'results', `${generatedAt.replace(/[:.]/gu, '-')}-${label}`);
  await mkdir(resolve('evals', 'results'), { recursive: true });
  await writeFile(resolve(`${base}.json`), `${JSON.stringify({ report, run }, null, 2)}\n`);
  await writeFile(resolve(`${base}.md`), renderMarkdown(report));
  print(
    `${report.mode} ${model} effort ${effort}: ${String(report.cases)} cases, ` +
      `precision ${pct(report.overall.precision)}, recall ${pct(report.overall.recall)}, F1 ${pct(report.overall.f1)}, ` +
      `${String(report.calls)} calls, $${report.cost.totalUsd.toFixed(4)} at list prices.`,
  );
  print(`Results: ${base}.json and ${base}.md`);
  return 0;
}

process.exitCode = await main();
