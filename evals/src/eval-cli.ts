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
  type CreateMessage,
} from '@codewarden/core';
import { isPublishable } from './dataset.js';
import { DEFAULT_DATASET_DIR, loadDataset } from './load-dataset.js';
import { createRecordingStore, recordingCreate, replayingCreate } from './recordings.js';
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
      `No labelled cases yet (${String(dataset.unlabelled.length)} captured findings wait for labels; D38): nothing to score.`,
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
  });
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  const out = resolve('evals', 'results', `${stamp}-${label}.json`);
  await mkdir(resolve('evals', 'results'), { recursive: true });
  await writeFile(
    out,
    `${JSON.stringify({ mode: values.live ? 'live' : 'replay', cases: cases.length, ...run }, null, 2)}\n`,
  );
  print(
    `${values.live ? 'live' : 'replay'} ${model} effort ${effort}: ${String(cases.length)} cases, ` +
      `precision ${pct(run.overall.precision)}, recall ${pct(run.overall.recall)}, F1 ${pct(run.overall.f1)}, ` +
      `${String(run.calls)} calls, $${run.costUsd.toFixed(4)} at list prices.`,
  );
  print(`Results: ${join('evals', 'results', `${stamp}-${label}.json`)}`);
  return 0;
}

process.exitCode = await main();
