import { describe, expect, it } from 'vitest';
import { createMemoryDeliveryStore } from './deliveries.js';

describe('createMemoryDeliveryStore', () => {
  it('claims a delivery once', async () => {
    const store = createMemoryDeliveryStore();
    expect(await store.claim('a')).toBe(true);
    expect(await store.claim('a')).toBe(false);
    expect(await store.claim('b')).toBe(true);
  });

  it('lets a released delivery be claimed again', async () => {
    const store = createMemoryDeliveryStore();
    await store.claim('a');
    await store.release('a');
    expect(await store.claim('a')).toBe(true);
  });

  it('forgets claims older than the TTL', async () => {
    let now = 0;
    const store = createMemoryDeliveryStore({ ttlMs: 1000, now: () => now });
    await store.claim('a');
    now = 999;
    expect(await store.claim('a')).toBe(false);
    now = 1000;
    expect(await store.claim('a')).toBe(true);
  });

  it('drops the oldest claims beyond the entry cap', async () => {
    const store = createMemoryDeliveryStore({ maxEntries: 2 });
    await store.claim('a');
    await store.claim('b');
    await store.claim('c');
    expect(await store.claim('b')).toBe(false);
    expect(await store.claim('c')).toBe(false);
    expect(await store.claim('a')).toBe(true);
  });
});
