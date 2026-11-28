// `npm run eval [-- --live [--record]] [--model <id>] [--effort <level>] [--label <name>]`
// (task 3.5). Replay (default) answers from evals/recordings and fails on a missing recording;
// --live calls the API (paid; needs the provider's key: ANTHROPIC_API_KEY, or OPENAI_API_KEY with
// CODEWARDEN_TRIAGE_PROVIDER=openai, under the lifetime cap, D77) and --record saves its
// responses. Only labels a person wrote or reviewed are scored. Results go to
// evals/results/<time>-<label>.json.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import {
  anthropicTriageClient,
  CREDENTIAL_NAMES,
  createMessageFromEnvironment,
  createResponseFromEnvironment,
  createTriageClient,
  EFFORT_LEVELS,
  hasTriageCredentials,
  isOpenAITriageModel,
  lifetimeBudgetNotice,
  loadCoreConfig,
  createLocalRunner,
  openAITriageClient,
  type TriageClient,
} from '@codewarden/core';
import { isPublishable, SPLITS } from './dataset.js';
import { DEFAULT_DATASET_DIR, loadDataset } from './load-dataset.js';
import {
  createRecordingStore,
  recordingCreate,
  recordingCreateResponse,
  replayingCreate,
  replayingCreateResponse,
} from './recordings.js';
import { buildReport, renderMarkdown } from './report.js';
import { runEval } from './runner.js';

const { values } = parseArgs({
  options: {
    live: { type: 'boolean', default: false },
    record: { type: 'boolean', default: false },
    model: { type: 'string' },
    effort: { type: 'string' },
    label: { type: 'string', default: 'run' },
    // Score only one split, for example the held-out `test` split for published numbers.
    split: { type: 'string' },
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
  const { provider } = core.triage;
  const model = values.model ?? core.triage.model;
  if ((provider === 'openai') !== isOpenAITriageModel(model)) {
    print(`--model ${model} does not belong to the configured provider (${provider}).`);
    return 2;
  }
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
  const split = values.split === undefined ? undefined : z.enum(SPLITS).parse(values.split);
  const cases = dataset.cases.filter(
    (evalCase) =>
      isPublishable(evalCase.label) && (split === undefined || evalCase.split === split),
  );
  if (cases.length === 0) {
    print(
      `No labelled cases yet (${String(dataset.unlabelled.length)} captured findings wait for labels; D38; ` +
        `${String(dataset.feedback.filter((c) => c.confirmation === null).length)} feedback candidates wait for confirmation): nothing to score.`,
    );
    return 0;
  }

  const store = createRecordingStore(resolve('evals', 'recordings'));
  let client: TriageClient;
  if (values.live) {
    if (!hasTriageCredentials(process.env, provider)) {
      print(`--live needs ${CREDENTIAL_NAMES[provider]}.`);
      return 2;
    }
    // Live calls go through createTriageClient, so the lifetime cap (D77) applies to them.
    if (provider === 'openai') {
      const live = createResponseFromEnvironment(process.env);
      client = createTriageClient(core, process.env, 'eval', {
        createResponse: values.record ? recordingCreateResponse(store, live) : live,
      });
    } else {
      const live = createMessageFromEnvironment();
      client = createTriageClient(core, process.env, 'eval', {
        createMessage: values.record ? recordingCreate(store, live) : live,
      });
    }
  } else {
    // Replay costs nothing, so it is not charged to the lifetime ledger.
    client =
      provider === 'openai'
        ? openAITriageClient(replayingCreateResponse(store))
        : anthropicTriageClient(replayingCreate(store));
  }

  const run = await runEval({
    cases,
    client,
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
  const lifetime = await client.lifetimeBudget?.status();
  if (lifetime !== undefined) {
    print(
      `Lifetime ${provider} triage budget: US$${lifetime.remainingUsd.toFixed(4)} of US$${lifetime.limitUsd.toFixed(2)} left.`,
    );
    const notice = lifetimeBudgetNotice(lifetime);
    if (notice !== undefined) print(notice.text);
  }
  return 0;
}

process.exitCode = await main();
