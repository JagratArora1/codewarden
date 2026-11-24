import { createHash } from 'node:crypto';

/**
 * Secret markers (ARCHITECTURE §8.4). A detected secret is replaced everywhere codewarden
 * repeats it (LLM prompts, findings, logs, PR comments) by `[REDACTED:<rule>:<digest>]`.
 * The digest lets a reader tell two secrets apart, or see that two findings are the same secret,
 * without the value. It is 6 hex characters (24 bits) of a domain-separated sha256: too short to
 * confirm a guessed weak password with confidence, and never comparable to a plain sha256 of the
 * value. Task 1.9 extends this module with the full redactor.
 */

export const SECRET_DIGEST_SCHEME = 'codewarden-secret/v1';
export const SECRET_DIGEST_LENGTH = 6;

export function secretDigest(value: string): string {
  return createHash('sha256')
    .update(JSON.stringify([SECRET_DIGEST_SCHEME, value]), 'utf8')
    .digest('hex')
    .slice(0, SECRET_DIGEST_LENGTH);
}

export function secretMarker(ruleId: string, value: string): string {
  return `[REDACTED:${ruleId}:${secretDigest(value)}]`;
}
