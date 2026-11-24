import { createHash } from 'node:crypto';

/**
 * Secret redaction (ARCHITECTURE §8.4). Text bound for the LLM, logs, findings or PR comments
 * has every secret replaced by `[REDACTED:<rule>:<digest>]`:
 *   1. values a secret scanner reported (gitleaks), wherever they appear;
 *   2. generic detectors: PEM private keys, AWS access key IDs, GitHub tokens, Anthropic keys,
 *      JWTs, passwords in connection strings, high-entropy values assigned to secret-looking
 *      names.
 * Redaction is idempotent (markers are never matched again) and every pattern runs in linear
 * time, because the text is attacker-controlled.
 *
 * The digest lets a reader tell two secrets apart, or see that two findings are the same secret,
 * without the value. It is 6 hex characters (24 bits) of a domain-separated sha256: too short to
 * confirm a guessed weak password with confidence, and never comparable to a plain sha256 of the
 * value (D27).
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

const NEWLINE = String.fromCharCode(10);

/**
 * The marker plus as many line breaks as the value had, so redacting a multi-line value (a PEM
 * key) keeps every later line on its original line number.
 */
function replacementFor(ruleId: string, value: string): string {
  return secretMarker(ruleId, value) + NEWLINE.repeat(value.split(NEWLINE).length - 1);
}

/** Any marker this module (or the gitleaks adapter) writes; never redacted again. */
const MARKER = /\[REDACTED:[A-Za-z0-9._-]{1,128}(?::[0-9a-f]{6})?\]/gu;

/** A value a secret scanner found, to be removed wherever it appears. */
export interface KnownSecret {
  readonly ruleId: string;
  readonly value: string;
}

export interface RedactionResult {
  readonly text: string;
  /** How many values were replaced. */
  readonly count: number;
  /** Which rules fired (sorted, unique); safe to log. */
  readonly rules: readonly string[];
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const length = Array.from(value).length;
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

interface Detector {
  readonly rule: string;
  /** Global regex. If it has a capture group named `secret`, only that part is replaced. */
  readonly pattern: RegExp;
  /** Extra check on the candidate value (entropy, placeholders). */
  readonly accept?: (value: string) => boolean;
}

const SECRET_NAME =
  '(?:secret|token|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?key|credentials?)';

const looksRandom = (minLength: number, minEntropy: number) => (value: string) =>
  value.length >= minLength && shannonEntropy(value) >= minEntropy && !/^(.)\1+$/u.test(value);

export const DETECTORS: readonly Detector[] = [
  {
    // A whole PEM private key block (12,000 characters covers an 8192-bit RSA key). Without an
    // END line (a code window cut the key short), everything that can be key body is taken:
    // base64, whitespace and escaped newlines.
    rule: 'private-key',
    pattern:
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]{0,12000}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|[A-Za-z0-9+/=\s\\]{0,12000})/gu,
  },
  {
    rule: 'aws-access-key-id',
    pattern:
      /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|AROA|APKA|ASCA|A3T[A-Z0-9])[A-Z0-9]{16}\b/gu,
  },
  {
    rule: 'github-token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/gu,
  },
  {
    rule: 'anthropic-api-key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,255}/gu,
  },
  {
    rule: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{0,4096}/gu,
  },
  {
    // scheme://user:password@host: only the password is replaced.
    rule: 'connection-string-password',
    pattern:
      /\b[A-Za-z][A-Za-z0-9+.-]{1,30}:\/\/[^\s:/@'"`]{1,256}:(?<secret>[^\s@/'"`]{1,256})@/gu,
    accept: (value) => !value.startsWith('[REDACTED:'),
  },
  {
    // name = "value" / name: 'value' / "name": "value" / $a['name'] => "value": quoted literals
    // only, so code such as `password = req.body.password` stays readable for triage.
    rule: 'secret-assignment',
    pattern: new RegExp(
      `${SECRET_NAME}[A-Za-z0-9_-]{0,40}["'\`\\]]{0,3}\\s{0,5}(?:=>|:=|=|:)\\s{0,5}["'\`](?<secret>[^"'\`\\s]{8,512})["'\`]`,
      'giu',
    ),
    accept: looksRandom(8, 3.0),
  },
  {
    // .env style: NAME=value with no quotes and no spaces.
    rule: 'secret-assignment',
    pattern: new RegExp(
      `^[ \\t]{0,8}(?:export[ \\t]{1,4})?[A-Z0-9_]{0,40}${SECRET_NAME}[A-Z0-9_]{0,40}=(?<secret>[A-Za-z0-9+/=_.~-]{16,512})[ \\t]*$`,
      'gimu',
    ),
    accept: looksRandom(16, 3.5),
  },
];

/** Spans of existing markers, so detectors never redact a marker again. */
function markerSpans(text: string): [number, number][] {
  return Array.from(text.matchAll(MARKER), (match) => [match.index, match.index + match[0].length]);
}

function applyDetector(text: string, detector: Detector): { text: string; count: number } {
  const protectedSpans = markerSpans(text);
  const overlapsMarker = (start: number, end: number) =>
    protectedSpans.some(([from, to]) => start < to && end > from);
  let count = 0;
  let out = '';
  let last = 0;
  // The `d` flag reports where the `secret` group sits inside the match.
  const pattern = new RegExp(detector.pattern.source, `${detector.pattern.flags}d`);
  for (const match of text.matchAll(pattern)) {
    const span = match.indices?.groups?.secret ?? match.indices?.[0];
    if (span === undefined) continue;
    const [start, end] = span;
    const value = text.slice(start, end);
    if (value === '' || overlapsMarker(start, end)) continue;
    if (detector.accept !== undefined && !detector.accept(value)) continue;
    out += text.slice(last, start) + replacementFor(detector.rule, value);
    last = end;
    count += 1;
  }
  return count === 0 ? { text, count } : { text: out + text.slice(last), count };
}

/**
 * Redact `text`: the known secrets first (longest first, so overlapping values don't leave
 * fragments), then every generic detector.
 */
export function redactText(text: string, known: readonly KnownSecret[] = []): RedactionResult {
  let result = text;
  let count = 0;
  const rules = new Set<string>();

  const ordered = [...known]
    .filter((secret) => secret.value.length >= 4)
    .sort((a, b) => b.value.length - a.value.length);
  for (const secret of ordered) {
    const pieces = result.split(secret.value);
    if (pieces.length > 1) {
      result = pieces.join(replacementFor(secret.ruleId, secret.value));
      count += pieces.length - 1;
      rules.add(secret.ruleId);
    }
  }

  for (const detector of DETECTORS) {
    const applied = applyDetector(result, detector);
    if (applied.count > 0) {
      result = applied.text;
      count += applied.count;
      rules.add(detector.rule);
    }
  }
  return { text: result, count, rules: [...rules].sort() };
}

/** A redactor bound to the secrets one scan found: `redactor(text).text`. */
export function createRedactor(
  known: readonly KnownSecret[] = [],
): (text: string) => RedactionResult {
  const snapshot = [...known];
  return (text: string) => redactText(text, snapshot);
}
