import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

function captureStream(): { stream: Writable; lines: () => string[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  return { stream, lines: () => chunks.join('').trim().split('\n') };
}

describe('createLogger', () => {
  it('censors secret-bearing fields even when a caller logs them by mistake', () => {
    const { stream, lines } = captureStream();
    const logger = createLogger({ destination: stream });

    logger.info(
      {
        apiKey: 'sk-ant-test-not-a-real-key',
        request: { headers: { authorization: 'Bearer abc123' } },
        installation: { webhookSecret: 'whsec-value', id: 42 },
      },
      'calling the API',
    );

    const [line] = lines();
    expect(line).toBeDefined();
    expect(line).not.toContain('sk-ant-test-not-a-real-key');
    expect(line).not.toContain('abc123');
    expect(line).not.toContain('whsec-value');

    const record = JSON.parse(line ?? '{}') as Record<string, unknown>;
    expect(record.apiKey).toBe('[REDACTED]');
    expect(record.msg).toBe('calling the API');
    expect(record.installation).toEqual({ webhookSecret: '[REDACTED]', id: 42 });
  });
});
