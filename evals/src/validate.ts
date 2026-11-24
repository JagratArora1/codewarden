// `npm run eval:validate [-- --require-targets] [-- --dir <path>]`: load the eval dataset,
// print its counts and the PLAN.md targets, and exit 1 if any file is invalid (or, with
// --require-targets, if a target is missed). Offline; reads only the dataset directory.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkTargets, formatSummary, summariseDataset } from './dataset-stats.js';
import { DEFAULT_DATASET_DIR, loadDataset } from './load-dataset.js';

const { values } = parseArgs({
  options: {
    dir: { type: 'string' },
    'require-targets': { type: 'boolean', default: false },
  },
  strict: true,
});

const dir = values.dir === undefined ? DEFAULT_DATASET_DIR : resolve(values.dir);
const dataset = await loadDataset(dir);
const summary = summariseDataset(dataset.cases, dataset.unlabelled.length);
const targets = checkTargets(summary);

process.stdout.write(`${formatSummary(summary, targets)}\n`);

if (dataset.problems.length > 0) {
  process.stdout.write(
    `\n${dataset.problems.length} problem(s):\n${dataset.problems.map((problem) => `  - ${problem}`).join('\n')}\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write('\nDataset files are valid.\n');
}
if (values['require-targets'] && targets.some((check) => !check.met)) {
  process.stdout.write('Some targets are not met.\n');
  process.exitCode = 1;
}
