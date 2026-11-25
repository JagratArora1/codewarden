import { describe, expect, it } from 'vitest';
import { createMemoryReviewLimiter } from './limiter.js';

describe('createMemoryReviewLimiter', () => {
  it('allows N starts per installation per rolling hour', async () => {
    let now = 0;
    const limiter = createMemoryReviewLimiter(2, () => now);
    expect(await limiter.allow(1)).toBe(true);
    await limiter.recordStart(1);
    await limiter.recordStart(1);
    expect(await limiter.allow(1)).toBe(false);
    expect(await limiter.allow(2)).toBe(true);
    now = 60 * 60 * 1000 + 1;
    expect(await limiter.allow(1)).toBe(true);
  });
});
