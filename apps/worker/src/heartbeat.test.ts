import { afterEach, describe, expect, it, vi } from 'vitest';
import { withHeartbeat } from './heartbeat.js';

describe('withHeartbeat', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('beats at once and then at every interval until the work ends', async () => {
    vi.useFakeTimers();
    const beat = vi.fn();
    let finish: (value: string) => void = () => undefined;
    const running = withHeartbeat(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
      beat,
      1000,
    );
    expect(beat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3500);
    expect(beat).toHaveBeenCalledTimes(4);
    finish('done');
    await expect(running).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(5000);
    expect(beat).toHaveBeenCalledTimes(4);
  });

  it('stops beating when the work fails, and runs plainly outside an activity', async () => {
    vi.useFakeTimers();
    const beat = vi.fn();
    await expect(
      withHeartbeat(() => Promise.reject(new Error('boom')), beat, 1000),
    ).rejects.toThrow('boom');
    await vi.advanceTimersByTimeAsync(5000);
    expect(beat).toHaveBeenCalledTimes(1);
    await expect(withHeartbeat(() => Promise.resolve(7))).resolves.toBe(7);
  });
});
