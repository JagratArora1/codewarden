// `npm run eval:label -- --labeller <name> [--source <id>|diffs] [--tool <tool>] [--case <id>]
// [--relabel] [--from-start] [--context <lines>] [--show-secrets]` (task 3.3b): label the
// captured eval candidates by hand, one key per answer. Labels go to evals/dataset/cases/ as
// soon as they are given; the resume cursor to .codewarden/label-state.json. Offline: it reads
// the dataset and the checkouts from `npm run eval:fetch`, and nothing else. People only (D38).
import { resolve } from 'node:path';
import { runLabelSession, parseLabelArgs } from './label-session.js';
import { DEFAULT_DATASET_DIR } from './load-dataset.js';

const parsed = parseLabelArgs(process.argv.slice(2));
if (parsed.ok) {
  process.exitCode = await runLabelSession(parsed.options, {
    input: process.stdin,
    output: process.stdout,
    datasetDir: DEFAULT_DATASET_DIR,
    sourcesDir: resolve('.codewarden', 'eval-sources'),
    statePath: resolve('.codewarden', 'label-state.json'),
    cwd: process.cwd(),
  });
} else {
  process.stdout.write(`${parsed.error}\n`);
  process.exitCode = 2;
}
