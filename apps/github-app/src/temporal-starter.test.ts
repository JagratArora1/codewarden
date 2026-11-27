import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { NamespaceNotFoundError } from '@temporalio/common';
import { describe, expect, it } from 'vitest';
import type { ReviewRequest } from './review-request.js';
import {
  createTemporalReviewStarter,
  REVIEW_WORKFLOW_TYPE,
  type WorkflowStarter,
} from './temporal-starter.js';

const request: ReviewRequest = {
  deliveryId: 'delivery-1',
  installationId: 99,
  repositoryId: 42,
  repositoryFullName: 'octo-org/demo-repo',
  repositoryPrivate: true,
  pullNumber: 7,
  action: 'opened',
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  fromFork: false,
};

function fakeWorkflows(outcome: () => Promise<unknown>) {
  const started: { type: string; options: Parameters<WorkflowStarter['start']>[1] }[] = [];
  const workflows: WorkflowStarter = {
    start: (type, options) => {
      started.push({ type, options });
      return outcome();
    },
  };
  return { workflows, started };
}

describe('createTemporalReviewStarter', () => {
  it('starts reviewPullRequest with the review workflow ID and the request', async () => {
    const { workflows, started } = fakeWorkflows(() => Promise.resolve({}));
    const starter = createTemporalReviewStarter(workflows, 'codewarden-review');
    expect(await starter.start(request)).toBe('started');
    expect(started).toEqual([
      {
        type: REVIEW_WORKFLOW_TYPE,
        options: {
          taskQueue: 'codewarden-review',
          workflowId: `review:42:7:${'a'.repeat(40)}`,
          args: [request],
          workflowIdReusePolicy: 'ALLOW_DUPLICATE_FAILED_ONLY',
        },
      },
    ]);
  });

  it('answers already-started when Temporal refuses the workflow ID', async () => {
    const { workflows } = fakeWorkflows(() =>
      Promise.reject(
        new WorkflowExecutionAlreadyStartedError('exists', 'review:42:7:x', REVIEW_WORKFLOW_TYPE),
      ),
    );
    const starter = createTemporalReviewStarter(workflows, 'codewarden-review');
    expect(await starter.start(request)).toBe('already-started');
  });

  it('passes other errors on, so the receiver releases the delivery', async () => {
    const { workflows } = fakeWorkflows(() => Promise.reject(new Error('unavailable')));
    const starter = createTemporalReviewStarter(workflows, 'codewarden-review');
    await expect(starter.start(request)).rejects.toThrow('unavailable');
  });
});

describe('a namespace that is not ready yet (D75)', () => {
  it('retries NamespaceNotFound twice, waiting 1 s then 2 s, and then starts', async () => {
    let calls = 0;
    const waits: number[] = [];
    const { workflows } = fakeWorkflows(() => {
      calls += 1;
      return calls < 3
        ? Promise.reject(new NamespaceNotFoundError('default'))
        : Promise.resolve({});
    });
    const starter = createTemporalReviewStarter(workflows, 'codewarden-review', (ms) => {
      waits.push(ms);
      return Promise.resolve();
    });
    expect(await starter.start(request)).toBe('started');
    expect(calls).toBe(3);
    expect(waits).toEqual([1000, 2000]);
  });

  it('gives up after three attempts and rethrows', async () => {
    const { workflows } = fakeWorkflows(() =>
      Promise.reject(new NamespaceNotFoundError('default')),
    );
    const starter = createTemporalReviewStarter(workflows, 'codewarden-review', () =>
      Promise.resolve(),
    );
    await expect(starter.start(request)).rejects.toBeInstanceOf(NamespaceNotFoundError);
  });

  it('does not retry any other error', async () => {
    let calls = 0;
    const { workflows } = fakeWorkflows(() => {
      calls += 1;
      return Promise.reject(new Error('unavailable'));
    });
    const starter = createTemporalReviewStarter(workflows, 'codewarden-review', () =>
      Promise.resolve(),
    );
    await expect(starter.start(request)).rejects.toThrow('unavailable');
    expect(calls).toBe(1);
  });
});
