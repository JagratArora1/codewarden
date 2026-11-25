import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createReviewActivities, NotImplementedError } from './activities.js';
import { NON_RETRYABLE_ERRORS } from './review-contract.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'codewarden-activities-'));
const activities = createReviewActivities({
  checkout: {
    workspaceRoot,
    limits: { maxFiles: 10, maxBytes: 1000, timeoutMs: 10_000 },
    token: () => Promise.reject(new NotImplementedError('4.7')),
  },
});

describe('createReviewActivities', () => {
  it('fails each unimplemented activity with a non-retryable error naming its task', async () => {
    const request = {} as never;
    await expect(activities.startCheckRun(request)).rejects.toThrow('PLAN.md task 4.7');
    await expect(activities.scan(request)).rejects.toThrow('PLAN.md task 4.6');
    await expect(activities.triage(request)).rejects.toThrow('PLAN.md task 4.6');
    await expect(activities.postReview(request)).rejects.toThrow('PLAN.md task 4.7');
    await expect(activities.concludeCheckRun(request)).rejects.toBeInstanceOf(NotImplementedError);
    expect(NON_RETRYABLE_ERRORS).toContain(new NotImplementedError('x').name);
  });

  it('cleans up workspaces inside the workspace root only', async () => {
    const workspace = join(workspaceRoot, 'review-1');
    mkdirSync(join(workspace, 'head'), { recursive: true });
    await activities.cleanup({ workspace });
    expect(existsSync(workspace)).toBe(false);
    await expect(activities.cleanup({ workspace: tmpdir() })).rejects.toThrow('outside');
  });
});
