import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { ConfigError, createLogger, loadCoreConfig } from '@codewarden/core';
import {
  createDatabase,
  createPgAuditSink,
  createPgSpendLedger,
  createPgUsageStore,
  loadDatabaseConfig,
} from '@codewarden/db';
import { loadGitHubAppCredentials } from '@codewarden/github-app';
import { createReviewActivities } from './activities.js';
import { loadWorkerConfig } from './config.js';
import { createGitHub } from './github.js';
import { createGitHubActivities } from './github-activities.js';
import {
  checkHostedConfig,
  MAX_REQUEST_BYTES,
  parseReviewOnceRequest,
  runReviewOnce,
} from './review-once.js';
import { logAuditRecorder, reviewActivityDeps } from './runtime.js';

/**
 * `npm run review:once -- --request-json <file|-> [--validate-only]` (D80): reviews one pull
 * request at one commit and exits, for the hosted mode's GitHub Actions runner. Exit 0 when the
 * review was posted or had already been posted; 1 when it failed (the check run is concluded
 * `neutral` first) or the request or configuration is invalid. `--validate-only` checks the
 * request and exits, needing no environment. Logs IDs and counts only.
 *
 * Environment: `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`; `CODEWARDEN_SANDBOX=docker` with the
 * image and `CODEWARDEN_OSV_DB_DIR`; optional `DATABASE_URL` (audit rows, daily budgets, and the
 * spend ledger that a lifetime cap requires) and triage credentials.
 */
const log = createLogger({ name: 'codewarden-review-once' });

async function readRequest(source: string): Promise<string> {
  if (source !== '-') return readFile(source, 'utf8');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    // One byte over the cap is enough for the parser to refuse it.
    if (size > MAX_REQUEST_BYTES) return 'x'.repeat(MAX_REQUEST_BYTES + 1);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { 'request-json': { type: 'string' }, 'validate-only': { type: 'boolean' } },
    strict: true,
    allowPositionals: false,
  });
  const source = values['request-json'];
  if (source === undefined || source === '') {
    log.error('usage: npm run review:once -- --request-json <file|-> [--validate-only]');
    return 1;
  }
  const request = parseReviewOnceRequest(await readRequest(source));
  if (values['validate-only'] === true) {
    log.info(
      { deliveryId: request.deliveryId, repositoryId: request.repositoryId },
      'review request valid',
    );
    return 0;
  }
  const config = loadWorkerConfig();
  const { triage } = checkHostedConfig(config, process.env);
  const github = createGitHub(loadGitHubAppCredentials());

  const database =
    (process.env.DATABASE_URL ?? '') === ''
      ? undefined
      : createDatabase(loadDatabaseConfig().url, { maxConnections: 2 });
  try {
    const audit = database === undefined ? logAuditRecorder(log) : createPgAuditSink(database.db);
    const deps = reviewActivityDeps({
      config,
      github,
      audit,
      env: process.env,
      log,
      ...(database === undefined
        ? {}
        : {
            usage: createPgUsageStore(database.db, {
              dailyBudgetUsd: loadCoreConfig().limits.dailyBudgetUsd,
            }),
            // Shared by every hosted run; refuses paid calls until seeded (ledger:import-file).
            spendLedger: createPgSpendLedger(database.db),
          }),
    });
    log.info(
      {
        deliveryId: request.deliveryId,
        installationId: request.installationId,
        repositoryId: request.repositoryId,
        pullNumber: request.pullNumber,
        sandbox: config.sandbox.mode,
        triage,
        storage: database === undefined ? 'log' : 'postgres',
      },
      'one-shot review starting',
    );
    const outcome = await runReviewOnce(request, {
      activities: createReviewActivities(deps),
      reviewCompleted: (pending) =>
        createGitHubActivities({ github, audit }).reviewCompleted(pending),
      log,
    });
    log.info({ deliveryId: request.deliveryId, ...outcome }, 'one-shot review finished');
    return 0;
  } finally {
    await database?.close();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  // The error's name and, for a configuration error, its issues (variable names only).
  const issues = error instanceof ConfigError ? { issues: error.issues } : {};
  log.error(
    { error: error instanceof Error ? error.name : typeof error, ...issues },
    'one-shot review failed',
  );
  process.exitCode = 1;
}
