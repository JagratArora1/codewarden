import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { ApiMessage, CreateMessage } from '@codewarden/core';

/**
 * Recorded Claude responses for replay mode (task 3.5). A recording is keyed by a sha256 of the
 * request parameters in canonical JSON (keys sorted), so a changed prompt, model, effort or
 * schema misses the recording and fails the run instead of silently reusing a stale answer.
 * Only the response is stored; the request (which holds code) is not.
 */

/** JSON with object keys sorted at every level, so equal requests hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  // Requests are JSON data; `undefined` (absent) is the only non-JSON value they can hold.
  return value === undefined ? 'null' : JSON.stringify(value);
}

export function requestKey(params: unknown): string {
  return createHash('sha256').update(canonicalJson(params)).digest('hex');
}

const UsageSchema = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_creation_input_tokens: z.number().nullable(),
  cache_read_input_tokens: z.number().nullable(),
  iterations: z
    .array(z.looseObject({ type: z.string(), input_tokens: z.number(), output_tokens: z.number() }))
    .nullable(),
});

/** A recorded response: exactly the parts of `ApiMessage` that triage reads. */
const ResponseSchema = z.object({
  id: z.string(),
  model: z.string(),
  stop_reason: z.string().nullable(),
  stop_details: z.object({ category: z.string().nullable() }).nullable(),
  content: z.array(z.looseObject({ type: z.string() })),
  usage: UsageSchema,
});

const RecordingSchema = z.object({
  key: z.string().regex(/^[0-9a-f]{64}$/u),
  model: z.string(),
  recordedAt: z.iso.datetime(),
  response: ResponseSchema,
});

/** No recording for a request in replay mode: re-record with `--live --record`. */
export class MissingRecordingError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(
      `no recording for request ${key.slice(0, 12)}: re-record with npm run eval -- --live --record`,
    );
    this.name = 'MissingRecordingError';
    this.key = key;
  }
}

export interface RecordingStore {
  read(key: string): Promise<ApiMessage | undefined>;
  write(key: string, response: ApiMessage): Promise<void>;
}

export function createRecordingStore(dir: string): RecordingStore {
  return {
    async read(key) {
      const text = await readFile(join(dir, `${key}.json`), 'utf8').catch(() => undefined);
      if (text === undefined) return undefined;
      const response: ApiMessage = RecordingSchema.parse(JSON.parse(text)).response;
      return response;
    },
    async write(key, response) {
      await mkdir(dir, { recursive: true });
      const recording = {
        key,
        model: response.model,
        recordedAt: new Date().toISOString(),
        response,
      };
      await writeFile(join(dir, `${key}.json`), `${JSON.stringify(recording, null, 2)}\n`);
    },
  };
}

/** Replay: answers only from recordings; a missing one throws `MissingRecordingError`. */
export function replayingCreate(store: RecordingStore): CreateMessage {
  return async (params) => {
    const key = requestKey(params);
    const recorded = await store.read(key);
    if (recorded === undefined) throw new MissingRecordingError(key);
    return recorded;
  };
}

/** Live with recording: calls the API and saves each response under its request key. */
export function recordingCreate(store: RecordingStore, live: CreateMessage): CreateMessage {
  return async (params) => {
    const response = await live(params);
    await store.write(requestKey(params), response);
    return response;
  };
}
