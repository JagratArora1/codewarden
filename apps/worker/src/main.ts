import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createLogger } from '@codewarden/core';
import { createReviewActivities } from './activities.js';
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

const connection = await NativeConnection.connect({ address: config.temporal.address });
try {
  const worker = await Worker.create({
    connection,
    namespace: config.temporal.namespace,
    taskQueue: config.temporal.taskQueue,
    workflowsPath,
    activities: createReviewActivities(),
  });
  log.info(
    { taskQueue: config.temporal.taskQueue, sandbox: config.sandbox.mode },
    'worker polling for reviews',
  );
  await worker.run();
} finally {
  await connection.close();
}
