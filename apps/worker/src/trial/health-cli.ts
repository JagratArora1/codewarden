import { allOk, formatCheck, runTrialChecks } from './health.js';
import { createTrialProbes } from './probes.js';

/**
 * `npm run trial:health` (reads `.env`): checks the trial's review stack on Jagrat's PC and
 * prints one line per check. Exit code 0 when every check is OK, 1 otherwise. Prints no secret,
 * no connection URL and no dependency error text (see `health.ts`).
 */
const results = await runTrialChecks(process.env, createTrialProbes(process.env));
// Exit once the lines are written, so a stuck gRPC or database handle can't hold the process.
process.stdout.write(`${results.map(formatCheck).join('\n')}\n`, () => {
  process.exit(allOk(results) ? 0 : 1);
});
