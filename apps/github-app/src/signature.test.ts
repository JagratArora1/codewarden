import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from './signature.js';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('verifyWebhookSignature', () => {
  it("matches GitHub's documented test vector", () => {
    // From GitHub's "Validating webhook deliveries" docs.
    expect(
      verifyWebhookSignature(
        "It's a Secret to Everybody",
        bytes('Hello, World!'),
        'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17',
      ),
    ).toBe(true);
  });

  const secret = 'test-webhook-secret-0123456789abcdef';
  const body = '{"action":"opened"}';
  const valid = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  it('accepts the signature of the exact bytes received', () => {
    expect(verifyWebhookSignature(secret, bytes(body), valid)).toBe(true);
  });

  it('rejects a missing header', () => {
    expect(verifyWebhookSignature(secret, bytes(body), undefined)).toBe(false);
  });

  it('rejects a body changed after signing, even by whitespace', () => {
    expect(verifyWebhookSignature(secret, bytes(`${body} `), valid)).toBe(false);
    expect(verifyWebhookSignature(secret, bytes('{"action":"closed"}'), valid)).toBe(false);
  });

  it('rejects a signature made with another secret', () => {
    const forged = `sha256=${createHmac('sha256', 'attacker-secret').update(body).digest('hex')}`;
    expect(verifyWebhookSignature(secret, bytes(body), forged)).toBe(false);
  });

  it('rejects malformed headers without throwing', () => {
    const hex = valid.slice('sha256='.length);
    for (const header of [
      '',
      hex, // no algorithm prefix
      `sha1=${hex}`, // the legacy X-Hub-Signature algorithm
      `sha256=${hex.slice(0, -2)}`, // too short
      `sha256=${hex}00`, // too long
      `sha256=${'z'.repeat(64)}`, // not hex
      `sha256= ${hex}`,
    ]) {
      expect(verifyWebhookSignature(secret, bytes(body), header)).toBe(false);
    }
  });

  it('never verifies against an empty secret', () => {
    const emptyKeySignature = `sha256=${createHmac('sha256', '').update(body).digest('hex')}`;
    expect(verifyWebhookSignature('', bytes(body), emptyKeySignature)).toBe(false);
  });
});
