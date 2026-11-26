// `npm run eval:gate`: replay the baseline dataset from its recordings and compare the report
// with evals/baseline.json (task 3.10). Offline. Exit 1 when a metric drifts or a recording is
// missing (re-record after changing the prompt, model or schema).
import { resolve } from 'node:path';
import { runGate } from './gate.js';
import { MissingRecordingError } from './recordings.js';

const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

try {
  const { report, problems } = await runGate(resolve('evals', 'baseline.json'), resolve('.'));
  if (problems.length > 0) {
    print(`Eval gate failed:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    process.exitCode = 1;
  } else {
    print(
      `Eval gate passed: ${String(report.cases)} cases, ${String(report.calls)} calls replayed.`,
    );
  }
} catch (error) {
  if (!(error instanceof MissingRecordingError)) throw error;
  print(`Eval gate failed: ${error.message}`);
  process.exitCode = 1;
}
