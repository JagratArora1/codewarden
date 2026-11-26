import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import {
  createDockerRunner,
  createLocalRunner,
  createLogger,
  loadCoreConfig,
  SANDBOX_SCAN_ROOT,
} from '@codewarden/core';
import {
  createDatabase,
  createPgAuditSink,
  createPgFeedbackStore,
  createPgUsageStore,
  loadDatabaseConfig,
  recentReviewTargets,
} from '@codewarden/db';
import { loadGitHubAppConfig } from '@codewarden/github-app';
import { createReviewActivities } from './activities.js';
import { loadWorkerConfig } from './config.js';
import { createFeedbackActivities } from './feedback.js';
import { createGitHub } from './github.js';
import { mergeBase } from './github-activities.js';
import { ensureReactionPolling, REACTION_POLL_WINDOW_MS } from './reaction-schedule.js';
import { createReactionActivities, parseReviewTarget } from './reactions.js';
import type { ScanTarget } from './scan.js';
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
/**
 * The Docker sandbox in production, which scans `dir` mounted at `/src`; local scanner processes
 * in development only (D29), which scan `dir` itself.
 */
function scannerFor(dir: string): ScanTarget {
  if (config.sandbox.mode === 'local') {
    const runner = createLocalRunner({
      binaries: {
        semgrep: { command: config.binaries.semgrep },
        gitleaks: { command: config.binaries.gitleaks },
        'osv-scanner': { command: config.binaries['osv-scanner'] },
      },
      timeoutMs: scanTimeoutMs,
    });
    return { runner, root: dir };
  }
  const runner = createDockerRunner({
    image: config.sandbox.image,
    sourceDir: dir,
    ...(config.sandbox.osvDatabaseDir === undefined
      ? {}
      : { osvDatabaseDir: config.sandbox.osvDatabaseDir }),
    limits: { memory: `${String(config.sandbox.memoryMb)}m`, cpus: config.sandbox.cpus },
    timeoutMs: scanTimeoutMs,
  });
  return { runner, root: SANDBOX_SCAN_ROOT };
}

const feedbackStore = database === undefined ? undefined : createPgFeedbackStore(database.db);
// Reaction polling (task 7.2) reads the audit log and stores reactions: database only. Without
// one, the activity is still registered and does nothing, in case the cron workflow exists.
const reactionActivities =
  database === undefined || feedbackStore === undefined
    ? {
        pollFeedbackReactions: () => Promise.resolve({ pullRequests: 0, comments: 0, recorded: 0 }),
      }
    : createReactionActivities({
        github,
        audit,
        store: feedbackStore,
        reviewedPullRequests: async () =>
          (
            await recentReviewTargets(database.db, new Date(Date.now() - REACTION_POLL_WINDOW_MS))
          ).flatMap(
            ({ installationId, target }) => parseReviewTarget(installationId, target) ?? [],
          ),
      });

const connection = await NativeConnection.connect({ address: config.temporal.address });
try {
  const worker = await Worker.create({
    connection,
    namespace: config.temporal.namespace,
    taskQueue: config.temporal.taskQueue,
    workflowsPath,
    activities: {
      // Reviewer feedback replies (task 7.1); stored only with DATABASE_URL.
      ...createFeedbackActivities({
        github,
        audit,
        ...(feedbackStore === undefined ? {} : { store: feedbackStore }),
      }),
      ...reactionActivities,
      ...createReviewActivities({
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
        scan: { scannerFor, gitTimeoutMs: config.checkout.timeoutSeconds * 1000 },
        triage: { env: process.env, logger: log, audit, ...(usage === undefined ? {} : { usage }) },
        github,
        audit,
      }),
    },
  });
  if (database !== undefined) {
    // The hourly reaction poll is a Temporal cron workflow; start it once if it isn't running.
    const clientConnection = await Connection.connect({ address: config.temporal.address });
    try {
      const client = new Client({
        connection: clientConnection,
        namespace: config.temporal.namespace,
      });
      const polling = await ensureReactionPolling(client.workflow, config.temporal.taskQueue);
      log.info({ polling }, 'reaction polling scheduled');
    } finally {
      await clientConnection.close();
    }
  }
  log.info(
    { taskQueue: config.temporal.taskQueue, sandbox: config.sandbox.mode },
    'worker polling for reviews',
  );
  await worker.run();
} finally {
  await connection.close();
  await database?.close();
}
