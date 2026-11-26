import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WorkflowFailedError } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTemporalFeedbackStarter,
  createTemporalReviewStarter,
  FEEDBACK_WORKFLOW_TYPE,
  REVIEW_WORKFLOW_TYPE,
  type FeedbackRequest,
  type ReviewRequest,
} from '@codewarden/github-app';
import { NotImplementedError } from './activities.js';
import type { FeedbackActivities, ReactionActivities } from './feedback-contract.js';
import type { ReviewActivities, ReviewOutcome } from './review-contract.js';
import { REACTION_POLL_WORKFLOW_TYPE } from './reaction-schedule.js';
import * as workflows from './workflows.js';

/**
 * Runs only with TEMPORAL_ADDRESS set, against an existing server (for example the
 * docker-compose Temporal): @temporalio/testing's own servers are downloaded, and tests may not
 * use the network. Each run uses a fresh task queue and random commit IDs, so runs don't collide.
 */
const address = process.env.TEMPORAL_ADDRESS ?? '';

class ConfigError extends Error {
  constructor() {
    super('scanner binary missing');
    this.name = 'ConfigError';
  }
}

/** PR numbers pick the behaviour: 2 and 5 fail the scan; 3 fails at once, non-retryably. */
const FAILING_SCAN = new Set([2, 5]);
const NOT_RETRYABLE = 3;

function request(pullNumber: number): ReviewRequest {
  return {
    deliveryId: randomUUID(),
    installationId: 99,
    repositoryId: 42,
    repositoryFullName: 'octo-org/demo-repo',
    repositoryPrivate: true,
    pullNumber,
    action: 'opened',
    headSha: randomBytes(20).toString('hex'),
    baseSha: 'b'.repeat(40),
    fromFork: false,
  };
}

/** Fake activities that record their calls per PR number. */
function recordingActivities(
  calls: Map<number, string[]>,
): ReviewActivities & FeedbackActivities & ReactionActivities {
  const note = (input: { pullNumber: number }, call: string): void => {
    calls.set(input.pullNumber, [...(calls.get(input.pullNumber) ?? []), call]);
  };
  return {
    startCheckRun: (req) => {
      note(req, 'startCheckRun');
      return req.pullNumber === NOT_RETRYABLE
        ? Promise.reject(new NotImplementedError('test'))
        : Promise.resolve({ checkRunId: 7 });
    },
    checkout: (req) => {
      note(req, 'checkout');
      return Promise.resolve({
        workspace: `/tmp/review-${String(req.pullNumber)}`,
        diffBase: 'b'.repeat(40),
      });
    },
    scan: ({ request: req }) => {
      note(req, 'scan');
      if (FAILING_SCAN.has(req.pullNumber)) return Promise.reject(new ConfigError());
      return Promise.resolve({
        reportId: 'r1',
        findingCount: 3,
        complete: true,
        failedScanners: [],
      });
    },
    triage: ({ request: req }) => {
      note(req, 'triage');
      return Promise.resolve({
        status: 'run',
        triagedCount: 3,
        costUsd: 0.01,
        budgetExhausted: false,
      });
    },
    postReview: ({ request: req, checkRunId }) => {
      note(req, `postReview:${String(checkRunId)}`);
      return Promise.resolve({ conclusion: 'failure', commentsPosted: 2 });
    },
    concludeCheckRun: ({ request: req, conclusion }) => {
      note(req, `concludeCheckRun:${conclusion}`);
      return Promise.resolve();
    },
    cleanup: () => Promise.resolve(),
    recordFeedback: (req) => {
      note(req, `recordFeedback:${req.signal}`);
      return Promise.resolve('recorded');
    },
    pollFeedbackReactions: () => Promise.resolve({ pullRequests: 0, comments: 0, recorded: 0 }),
  };
}

describe('workflow types', () => {
  it('exports a workflow function for each type the receiver starts', () => {
    expect(typeof workflows[REVIEW_WORKFLOW_TYPE]).toBe('function');
    expect(typeof workflows[FEEDBACK_WORKFLOW_TYPE]).toBe('function');
    expect(typeof workflows[REACTION_POLL_WORKFLOW_TYPE]).toBe('function');
  });
});

describe.skipIf(address === '')('reviewPullRequest (Temporal)', { timeout: 60_000 }, () => {
  const taskQueue = `codewarden-test-${randomUUID()}`;
  const calls = new Map<number, string[]>();
  let env: TestWorkflowEnvironment;
  let worker: Worker;
  let running: Promise<void>;

  beforeAll(async () => {
    // ERROR only: the failure tests make the worker log expected warnings.
    Runtime.install({ logger: new DefaultLogger('ERROR') });
    env = await TestWorkflowEnvironment.createFromExistingServer({ address });
    worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath: fileURLToPath(new URL('./workflows.ts', import.meta.url)),
      activities: recordingActivities(calls),
    });
    running = worker.run();
  }, 120_000);

  afterAll(async () => {
    worker.shutdown();
    await running;
    await env.teardown();
  }, 60_000);

  const execute = (req: ReviewRequest): Promise<ReviewOutcome> =>
    env.client.workflow.execute(REVIEW_WORKFLOW_TYPE, {
      taskQueue,
      workflowId: `test-${randomUUID()}`,
      args: [req],
    });

  it('runs the activities in order and returns the posted outcome', async () => {
    await expect(execute(request(1))).resolves.toEqual({
      conclusion: 'failure',
      findingCount: 3,
      commentsPosted: 2,
    });
    expect(calls.get(1)).toEqual(['startCheckRun', 'checkout', 'scan', 'triage', 'postReview:7']);
  });

  it('concludes the check run neutral and fails without retrying a non-retryable error', async () => {
    const failure = await execute(request(2)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkflowFailedError);
    expect(calls.get(2)).toEqual(['startCheckRun', 'checkout', 'scan', 'concludeCheckRun:neutral']);
  });

  it('fails fast, without retrying, on a non-retryable error', async () => {
    const started = Date.now();
    await expect(execute(request(NOT_RETRYABLE))).rejects.toBeInstanceOf(WorkflowFailedError);
    expect(calls.get(NOT_RETRYABLE)).toEqual(['startCheckRun']);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('starts one review per head commit, and lets a failed review be started again', async () => {
    const starter = createTemporalReviewStarter(env.client.workflow, taskQueue);
    const once = request(4);
    expect(await starter.start(once)).toBe('started');
    expect(await starter.start({ ...once, deliveryId: randomUUID() })).toBe('already-started');
    await env.client.workflow.getHandle(`review:42:4:${once.headSha}`).result();
    expect(await starter.start(once)).toBe('already-started');

    const failing = request(5);
    expect(await starter.start(failing)).toBe('started');
    await expect(
      env.client.workflow.getHandle(`review:42:5:${failing.headSha}`).result(),
    ).rejects.toBeInstanceOf(WorkflowFailedError);
    expect(await starter.start(failing)).toBe('started');
  });

  it('records a feedback reply once per reply comment', async () => {
    const feedback: FeedbackRequest = {
      deliveryId: randomUUID(),
      installationId: 99,
      repositoryId: 42,
      repositoryFullName: 'octo-org/demo-repo',
      pullNumber: 60 + Math.floor(Math.random() * 1000),
      commentId: Math.floor(Math.random() * 1_000_000_000) + 1,
      inReplyToId: 4001,
      userId: 77,
      userLogin: 'reviewer-1',
      signal: 'fp',
      reason: 'the input is a constant',
    };
    const starter = createTemporalFeedbackStarter(env.client.workflow, taskQueue);
    expect(await starter.start(feedback)).toBe('started');
    expect(await starter.start({ ...feedback, deliveryId: randomUUID() })).toBe('already-started');
    const id = `feedback:42:${String(feedback.commentId)}`;
    await expect(env.client.workflow.getHandle(id).result()).resolves.toBe('recorded');
    expect(calls.get(feedback.pullNumber)).toEqual(['recordFeedback:fp']);
  });
});
