import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type {
  ApiMessage,
  CreateMessage,
  CreateResponse,
  OpenAIApiResponse,
} from '@codewarden/core';

/**
 * Recorded model responses for replay mode (task 3.5). A recording is keyed by a sha256 of the
 * request parameters in canonical JSON (keys sorted), so a changed prompt, model, effort or
 * schema misses the recording and fails the run instead of silently reusing a stale answer.
 * Only the response is stored; the request (which holds code) is not.
 *
 * Claude recordings are keyed by the Messages API parameters alone (unchanged since D61, so the
 * committed recordings still match). OpenAI recordings (D77) are keyed by
 * `{ provider: 'openai', request }`, a different preimage, so the two providers' recordings never
 * collide, and their files say `"provider": "openai"`.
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

/** The key of an OpenAI request: namespaced by provider, so it can't equal a Claude key. */
export function openAIRequestKey(params: unknown): string {
  return requestKey({ provider: 'openai', request: params });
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

/** The message content parts OpenAI triage reads: output text and refusals. */
const OpenAIContentPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('output_text'), text: z.string() }),
  z.object({ type: z.literal('refusal'), refusal: z.string() }),
]);

/** A recorded OpenAI response: exactly the parts of `OpenAIApiResponse` that triage reads. */
const OpenAIResponseSchema = z.object({
  id: z.string(),
  model: z.string(),
  status: z.string().optional(),
  incomplete_details: z.object({ reason: z.string().optional() }).nullable(),
  output: z.array(
    z.object({ type: z.literal('message'), content: z.array(OpenAIContentPartSchema) }),
  ),
  usage: z
    .object({
      input_tokens: z.number().int().min(0),
      input_tokens_details: z.object({
        cached_tokens: z.number().int().min(0),
        cache_write_tokens: z.number().int().min(0).optional(),
      }),
      output_tokens: z.number().int().min(0),
    })
    .optional(),
});

const OpenAIRecordingSchema = z.object({
  provider: z.literal('openai'),
  key: z.string().regex(/^[0-9a-f]{64}$/u),
  model: z.string(),
  recordedAt: z.iso.datetime(),
  response: OpenAIResponseSchema,
});

/**
 * Keep only what triage reads: message text and refusals, status and usage (zod objects drop
 * every other key). Reasoning items and other output items are left out.
 */
export function minimalOpenAIResponse(response: OpenAIApiResponse): OpenAIApiResponse {
  const output = response.output.flatMap((item) => {
    if (item.type !== 'message' || !('content' in item) || !Array.isArray(item.content)) return [];
    const parts: unknown[] = item.content;
    const content = parts.flatMap((part) => {
      const parsed = OpenAIContentPartSchema.safeParse(part);
      return parsed.success ? [parsed.data] : [];
    });
    return [{ type: 'message' as const, content }];
  });
  return OpenAIResponseSchema.parse({ ...response, output });
}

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
  readOpenAI(key: string): Promise<OpenAIApiResponse | undefined>;
  writeOpenAI(key: string, response: OpenAIApiResponse): Promise<void>;
}

export function createRecordingStore(dir: string): RecordingStore {
  const load = (key: string): Promise<string | undefined> =>
    readFile(join(dir, `${key}.json`), 'utf8').catch(() => undefined);
  const save = async (key: string, recording: unknown): Promise<void> => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${key}.json`), `${JSON.stringify(recording, null, 2)}\n`);
  };
  return {
    async read(key) {
      const text = await load(key);
      if (text === undefined) return undefined;
      const response: ApiMessage = RecordingSchema.parse(JSON.parse(text)).response;
      return response;
    },
    async write(key, response) {
      await save(key, {
        key,
        model: response.model,
        recordedAt: new Date().toISOString(),
        response,
      });
    },
    async readOpenAI(key) {
      const text = await load(key);
      if (text === undefined) return undefined;
      const response: OpenAIApiResponse = OpenAIRecordingSchema.parse(JSON.parse(text)).response;
      return response;
    },
    async writeOpenAI(key, response) {
      await save(key, {
        provider: 'openai',
        key,
        model: response.model,
        recordedAt: new Date().toISOString(),
        response: minimalOpenAIResponse(response),
      });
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

/** OpenAI replay (D77): answers only from OpenAI recordings. */
export function replayingCreateResponse(store: RecordingStore): CreateResponse {
  return async (params) => {
    const key = openAIRequestKey(params);
    const recorded = await store.readOpenAI(key);
    if (recorded === undefined) throw new MissingRecordingError(key);
    return recorded;
  };
}

/** OpenAI live with recording: saves the trimmed response under its namespaced key. */
export function recordingCreateResponse(
  store: RecordingStore,
  live: CreateResponse,
): CreateResponse {
  return async (params, options) => {
    const response = await live(params, options);
    await store.writeOpenAI(openAIRequestKey(params), response);
    return response;
  };
}
