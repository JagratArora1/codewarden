import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runTrialChecks } from './health.js';
import { createTrialProbes, runCommand } from './probes.js';
import { COMPOSE_UP_ARGS, composeEnv, migrateDatabase, startTrial } from './start.js';

/**
 * `npm run trial:start` (reads `.env`): compose services, migrations and a preflight check, then
 * the three commands to run. See `start.ts` for why it doesn't start them itself.
 */

// The repo root, from `apps/worker/src/trial/` (tsx) or `apps/worker/dist/trial/` (built).
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
/** The first start can pull both images. */
const COMPOSE_TIMEOUT_MS = 5 * 60 * 1000;
const COMPOSE_MAX_OUTPUT_BYTES = 1024 * 1024;

const probes = createTrialProbes(process.env);
const code = await startTrial({
  composeUp: () =>
    runCommand('docker', COMPOSE_UP_ARGS, {
      cwd: repoRoot,
      env: composeEnv(process.env),
      timeoutMs: COMPOSE_TIMEOUT_MS,
      maxOutputBytes: COMPOSE_MAX_OUTPUT_BYTES,
    }),
  migrate: () => migrateDatabase(process.env),
  check: (checks) => runTrialChecks(process.env, probes, { checks }),
  print: (line) => {
    process.stdout.write(`${line}\n`);
  },
  sleep: (ms) => sleep(ms),
  now: () => Date.now(),
});
// Exit once everything is written, so a stuck gRPC or database handle can't hold the process.
process.stdout.write('', () => {
  process.exit(code);
});
