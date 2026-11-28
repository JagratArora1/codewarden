import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { ConfigError } from '@codewarden/core';
import { NON_RETRYABLE_ERRORS } from './review-contract.js';

/**
 * What the hosted mode's one-shot runners share (D80, D83): `npm run review:once`,
 * `npm run feedback:once` and `npm run reactions:once` each do one unit of work on a GitHub
 * Actions runner, with the Temporal workflow's attempt counts, and exit. Requests arrive as a
 * JSON file (or stdin) written from the workflow's inputs and are validated with zod; logs hold
 * IDs, counts and error names only.
 */

type Logger = Readonly<{
  error: (fields: object, message: string) => void;
}>;

/** A request file is small; anything larger is refused before parsing. */
export const MAX_REQUEST_BYTES = 64 * 1024;

/** Reads `--request-json`: a file path, or `-` for stdin (capped at `MAX_REQUEST_BYTES` + 1). */
export async function readRequestSource(
  source: string,
  stdin: AsyncIterable<unknown> = process.stdin,
): Promise<string> {
  if (source !== '-') return readFile(source, 'utf8');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    // One byte over the cap is enough for the parser to refuse it.
    if (size > MAX_REQUEST_BYTES) return 'x'.repeat(MAX_REQUEST_BYTES + 1);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A request as JSON: either the request object itself (`direct`) or the workflow's string inputs
 * (as `toJSON(inputs)` writes them), turned into one by `fromInputs`. Errors name fields only:
 * the values are untrusted input.
 */
export function parseRequestText<T>(
  text: string,
  direct: z.ZodType<T>,
  fromInputs: (json: unknown) => T,
): T {
  if (Buffer.byteLength(text, 'utf8') > MAX_REQUEST_BYTES) {
    throw new ConfigError([`request: larger than ${String(MAX_REQUEST_BYTES)} bytes`]);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ConfigError(['request: not JSON']);
  }
  const asRequest = direct.safeParse(json);
  if (asRequest.success) return asRequest.data;
  try {
    return fromInputs(json);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    throw new ConfigError(
      error.issues.map((issue) => `request.${issue.path.map(String).join('.')}: ${issue.message}`),
    );
  }
}

/** Attempts per step and the first wait, doubled after each failure up to `maxDelayMs`. */
export interface RetryPolicy {
  readonly attempts: number;
  readonly firstDelayMs: number;
  readonly maxDelayMs: number;
}

export const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;

const NON_RETRYABLE: ReadonlySet<string> = new Set(NON_RETRYABLE_ERRORS);

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `work` up to `policy.attempts` times, as a Temporal retry policy would; errors named in
 * `NON_RETRYABLE_ERRORS` (a `ConfigError`, for example) are thrown at once.
 */
export async function withRetries<T>(
  work: () => Promise<T>,
  policy: RetryPolicy,
  options: {
    readonly sleep?: ((ms: number) => Promise<void>) | undefined;
    readonly onRetry: (attempt: number, error: unknown) => void;
  },
): Promise<T> {
  const wait = options.sleep ?? sleep;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= policy.attempts || NON_RETRYABLE.has(errorName(error))) throw error;
      options.onRetry(attempt, error);
      await wait(Math.min(policy.maxDelayMs, policy.firstDelayMs * 2 ** (attempt - 1)));
    }
  }
}

/**
 * Runs a one-shot command's `main` and returns the process exit code: `main`'s own, or 1 after
 * logging the error's name and, for a configuration error, its issues (variable or field names
 * only, never values).
 */
export async function runOneShot(
  log: Logger,
  failureMessage: string,
  main: () => Promise<number>,
): Promise<number> {
  try {
    return await main();
  } catch (error) {
    const issues = error instanceof ConfigError ? { issues: error.issues } : {};
    log.error({ error: errorName(error), ...issues }, failureMessage);
    return 1;
  }
}
