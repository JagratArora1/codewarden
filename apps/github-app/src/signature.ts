import { createHmac, timingSafeEqual } from 'node:crypto';

/** GitHub sends `X-Hub-Signature-256: sha256=<64 hex chars>`, an HMAC-SHA256 of the raw body. */
const SIGNATURE_HEADER_PATTERN = /^sha256=([0-9a-f]{64})$/i;

/**
 * Verify a GitHub webhook signature against the exact bytes received, before any parsing.
 * Returns false for a missing, malformed or wrong signature and for an empty secret.
 * The comparison is constant-time (`timingSafeEqual` on equal-length digests).
 */
export function verifyWebhookSignature(
  secret: string,
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
): boolean {
  if (secret === '' || signatureHeader === undefined) return false;
  const match = SIGNATURE_HEADER_PATTERN.exec(signatureHeader);
  const receivedHex = match?.[1];
  if (receivedHex === undefined) return false;
  const received = Buffer.from(receivedHex, 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return received.length === expected.length && timingSafeEqual(received, expected);
}
