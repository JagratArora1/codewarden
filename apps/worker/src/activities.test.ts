import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createReviewActivities, NotImplementedError } from './activities.js';
import { NON_RETRYABLE_ERRORS } from './review-contract.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'codewarden-activities-'));
const routes: string[] = [];
const activities = createReviewActivities({
  checkout: {
    workspaceRoot,
    limits: { maxFiles: 10, maxBytes: 1000, timeoutMs: 10_000 },
    token: () => Promise.reject(new NotImplementedError('test')),
  },
  scan: { scannerFor: () => ({}) as never, gitTimeoutMs: 10_000 },
  triage: { env: {} },
  github: {
    api: () => ({
      request: (route) => {
        routes.push(route);
        return Promise.resolve({
          status: 200,
          data: {
            check_runs: [
              { id: 5, external_id: `review:42:7:${'a'.repeat(40)}`, status: 'in_progress' },
            ],
          },
        });
      },
    }),
    appSlug: () => Promise.resolve('codewarden-review'),
  },
});

describe('createReviewActivities', () => {
  it('routes the GitHub activities through the GitHub client', async () => {
    const request = {
      installationId: 1,
      repositoryId: 42,
      repositoryFullName: 'octo-org/demo-repo',
      pullNumber: 7,
      headSha: 'a'.repeat(40),
    } as never;
    await expect(activities.startCheckRun(request)).resolves.toEqual({ checkRunId: 5 });
    expect(routes[0]).toBe('GET /repos/{owner}/{repo}/commits/{ref}/check-runs');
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
