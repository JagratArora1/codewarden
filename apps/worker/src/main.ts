import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import {
  createDockerRunner,
  createLocalRunner,
  createLogger,
  loadCoreConfig,
  type ScannerRunner,
} from '@codewarden/core';
import {
  createDatabase,
  createPgAuditSink,
  createPgUsageStore,
  loadDatabaseConfig,
} from '@codewarden/db';
import { loadGitHubAppConfig } from '@codewarden/github-app';
import { createReviewActivities } from './activities.js';
import { loadWorkerConfig } from './config.js';
import { createGitHub } from './github.js';
import { mergeBase } from './github-activities.js';
import type { AuditRecorder } from './triage.js';

/**
 * Worker entry point (`npm run dev:worker`, reads `.env`): polls the review task queue on the
 * configured Temporal server. On Jagrat's PC for the trial (D37).
 */
const config = loadWorkerConfig();
const log = createLogger({ name: 'codewarden-worker' });
// workflows.ts from source (tsx), workflows.js from dist.
const workflowsPath = fileURLToPath(
  new URL(`./workflows${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);

// The App's credentials (the same .env values as the receiver): installation tokens for git and
// the REST calls, minted per installation and cached by Octokit.
const app = loadGitHubAppConfig();
const github = createGitHub({ appId: app.appId, privateKey: app.privateKey });
// With DATABASE_URL: daily budgets, the usage ledger and audit rows in Postgres (task 4.8).
const database =
  (process.env.DATABASE_URL ?? '') === ''
    ? undefined
    : createDatabase(loadDatabaseConfig().url, { maxConnections: 4 });
const usage =
  database === undefined
    ? undefined
    : createPgUsageStore(database.db, { dailyBudgetUsd: loadCoreConfig().limits.dailyBudgetUsd });
const audit: AuditRecorder =
  database === undefined
    ? {
        record: (entry) => {
          log.info({ audit: entry }, 'audit');
          return Promise.resolve();
        },
      }
    : createPgAuditSink(database.db);
const scanTimeoutMs = config.sandbox.timeoutSeconds * 1000;
/** The Docker sandbox in production; local scanner processes in development only (D29). */
function runnerFor(root: string): ScannerRunner {
  if (config.sandbox.mode === 'local') {
    return createLocalRunner({
      binaries: {
        semgrep: { command: config.binaries.semgrep },
        gitleaks: { command: config.binaries.gitleaks },
        'osv-scanner': { command: config.binaries['osv-scanner'] },
      },
      timeoutMs: scanTimeoutMs,
    });
  }
  return createDockerRunner({
    image: config.sandbox.image,
    sourceDir: root,
    ...(config.sandbox.osvDatabaseDir === undefined
      ? {}
      : { osvDatabaseDir: config.sandbox.osvDatabaseDir }),
    limits: { memory: `${String(config.sandbox.memoryMb)}m`, cpus: config.sandbox.cpus },
    timeoutMs: scanTimeoutMs,
  });
}

const connection = await NativeConnection.connect({ address: config.temporal.address });
try {
  const worker = await Worker.create({
    connection,
    namespace: config.temporal.namespace,
    taskQueue: config.temporal.taskQueue,
    workflowsPath,
    activities: createReviewActivities({
      checkout: {
        workspaceRoot: config.checkout.workspaceRoot,
        limits: {
          maxFiles: config.checkout.maxFiles,
          maxBytes: config.checkout.maxBytes,
          timeoutMs: config.checkout.timeoutSeconds * 1000,
        },
        token: (installationId) => github.installationToken(installationId),
        mergeBase: (request) => mergeBase(github, request),
      },
      scan: { runnerFor, gitTimeoutMs: config.checkout.timeoutSeconds * 1000 },
      triage: { env: process.env, logger: log, audit, ...(usage === undefined ? {} : { usage }) },
      github,
      audit,
    }),
  });
  log.info(
    { taskQueue: config.temporal.taskQueue, sandbox: config.sandbox.mode },
    'worker polling for reviews',
  );
  await worker.run();
} finally {
  await connection.close();
  await database?.close();
}
