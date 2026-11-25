import { describe, expect, it } from 'vitest';
import { PullRequestEventSchema, summarisePullRequestEvent } from './events.js';
import { reviewRequestFrom, reviewWorkflowId } from './review-request.js';

const event = PullRequestEventSchema.parse({
  action: 'synchronize',
  number: 12,
  installation: { id: 5 },
  repository: { id: 77, full_name: 'owner/repo.name_1', private: false, owner: { login: 'owner' } },
  pull_request: {
    title: 'dropped',
    head: { sha: 'c'.repeat(64), repo: { id: 77 } },
    base: { sha: 'd'.repeat(40), repo: { id: 77 } },
  },
});

describe('PullRequestEventSchema', () => {
  it('keeps only the fields codewarden uses', () => {
    expect(JSON.stringify(event)).not.toContain('dropped');
    expect(JSON.stringify(event)).not.toContain('login');
  });

  it('treats a missing draft flag as not a draft', () => {
    expect(summarisePullRequestEvent(event)).toEqual({
      action: 'synchronize',
      draft: false,
      fromFork: false,
    });
  });

  it('rejects repository names that could not come from GitHub', () => {
    const bad = { ...event, repository: { ...event.repository, full_name: 'owner/../x/y' } };
    expect(PullRequestEventSchema.safeParse(bad).success).toBe(false);
  });
});

describe('the owner type', () => {
  it('comes from the payload when present', () => {
    const org = PullRequestEventSchema.parse({
      ...event,
      repository: { ...event.repository, owner: { type: 'Organization' } },
    });
    expect(reviewRequestFrom(org, 'd').ownerType).toBe('Organization');
    expect(reviewRequestFrom(event, 'd').ownerType).toBeUndefined();
  });
});

describe('reviewRequestFrom and reviewWorkflowId', () => {
  it('builds the workflow input and an ID keyed on repository, PR and head commit', () => {
    const request = reviewRequestFrom(event, 'delivery-1');
    expect(request).toMatchObject({ repositoryId: 77, pullNumber: 12, headSha: 'c'.repeat(64) });
    expect(reviewWorkflowId(request)).toBe(`review:77:12:${'c'.repeat(64)}`);
  });
});
