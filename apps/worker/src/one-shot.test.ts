import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '@codewarden/core';
import { MAX_REQUEST_BYTES, readRequestSource, runOneShot, withRetries } from './one-shot.js';

async function* chunks(...parts: string[]): AsyncIterable<unknown> {
  for (const part of parts) {
    await Promise.resolve();
    yield Buffer.from(part);
  }
}

const named = (name: string): Error => Object.assign(new Error(name), { name });

describe('readRequestSource', () => {
  it('reads a file, or stdin for "-"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codewarden-one-shot-'));
    const file = join(dir, 'request.json');
    writeFileSync(file, '{"a":1}');
    expect(await readRequestSource(file)).toBe('{"a":1}');
    expect(await readRequestSource('-', chunks('{"a"', ':1}'))).toBe('{"a":1}');
  });

  it('stops reading stdin just past the cap, so the parser refuses it', async () => {
    const text = await readRequestSource('-', chunks('x'.repeat(MAX_REQUEST_BYTES), 'yy'));
    expect(text.length).toBe(MAX_REQUEST_BYTES + 1);
  });
});

describe('withRetries', () => {
  it('doubles the wait up to the cap, then rethrows the last error', async () => {
    const waits: number[] = [];
    const retried: number[] = [];
    let calls = 0;
    await expect(
      withRetries(
        () => {
          calls += 1;
          return Promise.reject(named('HttpError'));
        },
        { attempts: 5, firstDelayMs: 10, maxDelayMs: 50 },
        {
          sleep: (ms) => {
            waits.push(ms);
            return Promise.resolve();
          },
          onRetry: (attempt) => retried.push(attempt),
        },
      ),
    ).rejects.toThrow('HttpError');
    expect(calls).toBe(5);
    expect(waits).toEqual([10, 20, 40, 50]);
    expect(retried).toEqual([1, 2, 3, 4]);
  });

  it('does not retry an error the workflows mark non-retryable', async () => {
    let calls = 0;
    await expect(
      withRetries(
        () => {
          calls += 1;
          return Promise.reject(new ConfigError(['DATABASE_URL: required']));
        },
        { attempts: 5, firstDelayMs: 10, maxDelayMs: 50 },
        { sleep: () => Promise.resolve(), onRetry: () => undefined },
      ),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(calls).toBe(1);
  });

  it('returns the first success', async () => {
    let calls = 0;
    const value = await withRetries(
      () => {
        calls += 1;
        return calls < 2 ? Promise.reject(named('HttpError')) : Promise.resolve('done');
      },
      { attempts: 3, firstDelayMs: 1, maxDelayMs: 1 },
      { sleep: () => Promise.resolve(), onRetry: () => undefined },
    );
    expect(value).toBe('done');
  });
});

describe('runOneShot', () => {
  it('returns main’s exit code, or 1 with the error name and config issues only', async () => {
    const logged: { fields: object; message: string }[] = [];
    const log = { error: (fields: object, message: string) => logged.push({ fields, message }) };
    expect(await runOneShot(log, 'failed', () => Promise.resolve(0))).toBe(0);
    const secret = 'postgres://user:password-never-logged@db.invalid/x';
    expect(
      await runOneShot(log, 'failed', () =>
        Promise.reject(new ConfigError(['DATABASE_URL: must be a postgres:// URL'])),
      ),
    ).toBe(1);
    expect(
      await runOneShot(log, 'failed', () => Promise.reject(new Error(`could not use ${secret}`))),
    ).toBe(1);
    expect(logged).toEqual([
      {
        fields: { error: 'ConfigError', issues: ['DATABASE_URL: must be a postgres:// URL'] },
        message: 'failed',
      },
      { fields: { error: 'Error' }, message: 'failed' },
    ]);
    expect(JSON.stringify(logged)).not.toContain('password-never-logged');
  });
});
