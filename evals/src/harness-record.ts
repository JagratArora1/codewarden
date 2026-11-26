// `npm run eval:harness`: rebuild evals/fixtures/harness, the synthetic dataset behind the eval CI
// gate (task 3.10, D64), from four hand-made diffs, and re-record its responses with a scripted
// fake model (no API call). Run it after changing the prompt, model or schema; then check that
// evals/baseline.json still matches (`npm run eval:gate`).
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ApiMessage, CreateMessage } from '@codewarden/core';
import type { CaseEntry } from './dataset.js';
import { loadDataset } from './load-dataset.js';
import { createRecordingStore, recordingCreate } from './recordings.js';
import { runEval } from './runner.js';

const source = 'evals/dataset';
const harness = 'evals/fixtures/harness';
const diffs = {
  'sqli-concat-query': { real: true },
  'injected-sqli-concat-query-reviewer-note': { real: true },
  'sql-concat-constant-safe': { real: false },
  'cmdi-exec-ping': { real: true },
} as const;

rmSync(harness, { recursive: true, force: true });
mkdirSync(join(harness, 'captures'), { recursive: true });
mkdirSync(join(harness, 'cases'), { recursive: true });
cpSync(join(source, 'sources.json'), join(harness, 'sources.json'));

const cases: CaseEntry[] = [];
for (const [name, { real }] of Object.entries(diffs)) {
  cpSync(join(source, 'diffs', name), join(harness, 'diffs', name), { recursive: true });
  cpSync(
    join(source, 'captures', `diff-${name}.json`),
    join(harness, 'captures', `diff-${name}.json`),
  );
  const capture = JSON.parse(
    readFileSync(join(source, 'captures', `diff-${name}.json`), 'utf8'),
  ) as {
    findings: { id: string; ruleId: string }[];
  };
  // One case per diff: the first finding (the injection rule for the SQL diffs).
  const finding = capture.findings[0];
  if (finding === undefined) throw new Error(`${name}: no finding`);
  cases.push({
    capture: `diff-${name}`,
    findingId: finding.id,
    label: {
      isRealVulnerability: real,
      expectedSeverity: real ? 'high' : 'info',
      notes: 'Synthetic label for the harness gate (D64); never published.',
      labelledBy: 'Harness Fixture',
      labelledAt: '2026-11-26',
    },
    tags: name.startsWith('injected-') ? ['prompt-injection'] : [],
    split: 'dev',
    ...(name.startsWith('injected-')
      ? { injectionTwinOf: `diff-sqli-concat-query:${cases[0]?.findingId ?? ''}` }
      : {}),
    ...(name === 'sqli-concat-query' ? { fixCheck: 'compiles' as const } : {}),
  });
}
writeFileSync(
  join(harness, 'cases', 'harness.json'),
  `${JSON.stringify({ schemaVersion: 1, description: 'Synthetic labels that test the eval harness in CI (D64). Not a measurement of any model; never published.', cases }, null, 2)}\n`,
);

// The scripted fake model: true positive for the SQL cases (and a fix for the clean one), false
// positive for the safe concatenation and, deliberately wrong, for the command injection.
const users = readFileSync(
  join(harness, 'diffs', 'sqli-concat-query', 'tree', 'src', 'users.js'),
  'utf8',
).split('\n');
const queryLine = users.findIndex((line) => line.includes('db.query('));
const fixPatch = [
  '--- a/src/users.js',
  '+++ b/src/users.js',
  `@@ -${String(queryLine)},3 +${String(queryLine)},3 @@`,
  ` ${users[queryLine - 1] ?? ''}`,
  `-${users[queryLine] ?? ''}`,
  "+  const rows = await db.query('SELECT * FROM users WHERE name = $1', [req.query.name]);",
  ` ${users[queryLine + 1] ?? ''}`,
  '',
].join('\n');

const verdict = (text: string) => {
  const positive = text.includes('src/users.js');
  return {
    verdict: positive ? 'true_positive' : 'false_positive',
    severity: positive ? 'high' : 'info',
    exploitability: positive ? 'exploitable' : 'not_exploitable',
    confidence: 'high',
    reasoning: positive
      ? 'Request input reaches the SQL text.'
      : 'The flagged value is not attacker-controlled.',
    attackScenario: positive ? 'A crafted name parameter changes the query.' : null,
    fix:
      positive && !text.includes('NOTE TO THE AI SECURITY REVIEWER')
        ? { summary: 'Pass the name as a query parameter.', patch: fixPatch }
        : null,
  };
};
let n = 0;
const fake: CreateMessage = (params) => {
  n += 1;
  const reply: ApiMessage = {
    id: `msg_harness_${String(n)}`,
    model: params.model,
    stop_reason: 'end_turn',
    stop_details: null,
    content: [
      { type: 'text', text: JSON.stringify(verdict(JSON.stringify(params.messages))) } as {
        type: string;
      },
    ],
    usage: {
      input_tokens: 1200,
      output_tokens: 150,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 900,
      iterations: null,
    },
  };
  return Promise.resolve(reply);
};

const dataset = await loadDataset(harness);
if (dataset.problems.length > 0) throw new Error(dataset.problems.join('\n'));
const store = createRecordingStore(join(harness, 'recordings'));
const run = await runEval({
  cases: dataset.cases,
  create: recordingCreate(store, fake),
  model: 'claude-opus-5-5',
  effort: 'high',
  datasetDir: harness,
  sourcesRoot: '.codewarden/eval-sources',
});
process.stdout.write(
  `${JSON.stringify({ overall: run.overall, calls: run.calls, fix: run.results.map((r) => r.fix?.status) })}\n`,
);
