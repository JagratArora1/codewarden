import { describe, expect, it } from 'vitest';
import { createReviewActivities, NotImplementedError } from './activities.js';
import { NON_RETRYABLE_ERRORS } from './review-contract.js';

describe('createReviewActivities (stubs)', () => {
  it('fails each unimplemented activity with a non-retryable error naming its task', async () => {
    const activities = createReviewActivities();
    const request = {} as never;
    await expect(activities.startCheckRun(request)).rejects.toThrow('PLAN.md task 4.7');
    await expect(activities.checkout(request)).rejects.toThrow('PLAN.md task 4.5');
    await expect(activities.scan(request)).rejects.toThrow('PLAN.md task 4.6');
    await expect(activities.triage(request)).rejects.toThrow('PLAN.md task 4.6');
    await expect(activities.postReview(request)).rejects.toThrow('PLAN.md task 4.7');
    await expect(activities.concludeCheckRun(request)).rejects.toBeInstanceOf(NotImplementedError);
    expect(NON_RETRYABLE_ERRORS).toContain(new NotImplementedError('x').name);
  });

  it('cleans up nothing safely', async () => {
    await expect(createReviewActivities().cleanup({ workspace: '/nowhere' })).resolves.toBe(
      undefined,
    );
  });
});
