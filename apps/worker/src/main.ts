import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import {
  createDockerRunner,
  createLocalRunner,
  createLogger,
  type ScannerRunner,
} from '@codewarden/core';
import { createReviewActivities, NotImplementedError } from './activities.js';
import { loadWorkerConfig } from './config.js';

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
        // Installation access tokens come from the App's credentials with Octokit (task 4.7).
        token: () => Promise.reject(new NotImplementedError('4.7')),
      },
      scan: { runnerFor, gitTimeoutMs: config.checkout.timeoutSeconds * 1000 },
      triage: { env: process.env, logger: log },
    }),
  });
  log.info(
    { taskQueue: config.temporal.taskQueue, sandbox: config.sandbox.mode },
    'worker polling for reviews',
  );
  await worker.run();
} finally {
  await connection.close();
}
