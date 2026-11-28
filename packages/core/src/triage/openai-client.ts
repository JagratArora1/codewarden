import OpenAI from 'openai';
import { zodTextFormat } from 'openai/helpers/zod';
import { describeIssues } from '../issues.js';
import { maxCallCostUsd } from '../pricing.js';
import {
  DEFAULT_MAX_TOKENS,
  TriageApiError,
  type CallMeta,
  type ModelUsage,
  type TriageCallOptions,
  type TriageCallResult,
} from './client.js';
import type { TriagePrompt } from './prompt.js';
import { OPENAI_API_KEY_VARIABLE, promptTokenBound, type TriageClient } from './provider.js';
import { TriageVerdictWireSchema } from './verdict.js';

/**
 * Triage through OpenAI's Responses API (D77), the second provider behind `TriageClient`.
 *
 * - The same frozen system prompt goes in `instructions`; the PR context and the enveloped,
 *   redacted finding go in one user message, in the same order as for Claude, so the stable
 *   prefix is cached automatically.
 * - `text.format` is the verdict schema as a strict JSON schema (`zodTextFormat`). `create` is
 *   used rather than `parse`, which would throw on a refusal or a cut-off response and lose the
 *   usage (the same reasoning as D36); codewarden validates the output with zod itself.
 * - `store: false`: OpenAI keeps no copy of the request (it contains code).
 * - No tools, no `temperature`; `reasoning.effort` is always set (codewarden's levels map 1:1).
 * - The SDK is built with `maxRetries: 0`: a retried request after a timeout may be billed twice,
 *   so every attempt goes back through the lifetime cap instead.
 */

type ResponseParams = OpenAI.Responses.ResponseCreateParamsNonStreaming;

/** The usage fields this module reads (the SDK's `ResponseUsage` satisfies it). */
export interface OpenAIApiUsage {
  /** Includes cached and cache-written tokens. */
  readonly input_tokens: number;
  readonly input_tokens_details: {
    readonly cached_tokens: number;
    readonly cache_write_tokens?: number | undefined;
  };
  /** Includes reasoning tokens. */
  readonly output_tokens: number;
}

/** The parts of a response this module reads (the SDK's `Response` satisfies it). */
export interface OpenAIApiResponse {
  readonly id: string;
  readonly model: string;
  readonly status?: string | undefined;
  readonly incomplete_details: { readonly reason?: string | undefined } | null;
  readonly output: readonly { readonly type: string }[];
  readonly usage?: OpenAIApiUsage | undefined;
}

/** Sends one request. Injected, so tests use a fake and never reach the network. */
export type CreateResponse = (
  params: ResponseParams,
  options?: { readonly signal?: AbortSignal | undefined },
) => Promise<OpenAIApiResponse>;

/** The real call through the official SDK. */
export function sdkCreateResponse(client: OpenAI): CreateResponse {
  return (params, options) =>
    client.responses.create(
      params,
      options?.signal === undefined ? undefined : { signal: options.signal },
    );
}

/** The structured-output format: the same wire schema Claude gets. */
export const OPENAI_VERDICT_FORMAT_NAME = 'triage_verdict';

const userTexts = (prompt: TriagePrompt): string[] =>
  prompt.messages.flatMap((message) =>
    typeof message.content === 'string'
      ? [message.content]
      : message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])),
  );

/** The request body for one finding. */
export function buildOpenAITriageParams(
  prompt: TriagePrompt,
  options: TriageCallOptions,
): ResponseParams {
  return {
    model: options.model,
    instructions: prompt.system.map((block) => block.text).join('\n\n'),
    input: [
      {
        role: 'user',
        content: userTexts(prompt).map((text) => ({ type: 'input_text' as const, text })),
      },
    ],
    text: { format: zodTextFormat(TriageVerdictWireSchema, OPENAI_VERDICT_FORMAT_NAME) },
    reasoning: { effort: options.effort },
    max_output_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
    store: false,
  };
}

/** Typed SDK errors only, most specific first; anything else is a bug and propagates. */
function toTriageApiError(error: unknown): TriageApiError | undefined {
  if (error instanceof OpenAI.RateLimitError) {
    return new TriageApiError('rate limited', true, 429, error);
  }
  if (error instanceof OpenAI.InternalServerError) {
    return new TriageApiError(`server error ${String(error.status)}`, true, error.status, error);
  }
  if (error instanceof OpenAI.APIConnectionError) {
    return new TriageApiError('connection failed or timed out', true, undefined, error);
  }
  if (error instanceof OpenAI.APIError) {
    const status: unknown = error.status;
    const code = typeof status === 'number' ? status : undefined;
    return new TriageApiError(`request rejected (status ${String(code)})`, false, code, error);
  }
  return undefined;
}

/** OpenAI counts cached and cache-written tokens inside `input_tokens`; split them out. */
function usageOf(response: OpenAIApiResponse): ModelUsage[] {
  const usage = response.usage;
  if (usage === undefined) return [];
  const cached = usage.input_tokens_details.cached_tokens;
  const written = usage.input_tokens_details.cache_write_tokens ?? 0;
  return [
    {
      model: response.model,
      inputTokens: Math.max(0, usage.input_tokens - cached - written),
      outputTokens: usage.output_tokens,
      cacheCreationInputTokens: written,
      cacheReadInputTokens: cached,
    },
  ];
}

interface ContentPart {
  readonly type: string;
}
const isMessage = (item: {
  readonly type: string;
}): item is { readonly type: 'message'; readonly content: readonly ContentPart[] } =>
  item.type === 'message' && 'content' in item && Array.isArray(item.content);
const isOutputText = (
  part: ContentPart,
): part is { readonly type: string; readonly text: string } =>
  part.type === 'output_text' && 'text' in part && typeof part.text === 'string';

const contentParts = (response: OpenAIApiResponse): ContentPart[] =>
  response.output.filter(isMessage).flatMap((message) => [...message.content]);

/** An API-defined reason code, kept only when it looks like one (never model text). */
const reasonCode = (value: string | undefined): string =>
  value !== undefined && /^[a-z_]{1,40}$/u.test(value) ? value : 'unknown';

/**
 * Ask an OpenAI model for one verdict. A refusal is read from the message content's `refusal`
 * part (its text is model output and is never kept), and a response stopped by the content
 * filter counts as a refusal too.
 */
export async function callOpenAITriage(
  create: CreateResponse,
  prompt: TriagePrompt,
  options: TriageCallOptions,
  now: () => number = () => performance.now(),
): Promise<TriageCallResult> {
  const started = now();
  let response: OpenAIApiResponse;
  try {
    response = await create(buildOpenAITriageParams(prompt, options), { signal: options.signal });
  } catch (error) {
    const mapped = toTriageApiError(error);
    if (mapped === undefined) throw error;
    throw mapped;
  }
  const parts = contentParts(response);
  const refused = parts.some((part) => part.type === 'refusal');
  const incomplete =
    response.status === 'incomplete' ? reasonCode(response.incomplete_details?.reason) : undefined;
  const meta: CallMeta = {
    requestId: response.id,
    requestedModel: options.model,
    servedModel: response.model,
    fellBack: false,
    stopReason: refused ? 'refusal' : (incomplete ?? reasonCode(response.status)),
    latencyMs: now() - started,
    usage: usageOf(response),
  };

  // Check for a refusal before reading any content.
  if (refused) return { kind: 'refusal', category: null, meta };
  if (incomplete === 'content_filter') return { kind: 'refusal', category: incomplete, meta };
  if (incomplete === 'max_output_tokens') {
    return { kind: 'invalid', reason: 'the response was cut off at max_output_tokens', meta };
  }
  if (incomplete !== undefined) {
    return { kind: 'invalid', reason: `the response is incomplete (${incomplete})`, meta };
  }
  if (response.status !== undefined && response.status !== 'completed') {
    return {
      kind: 'invalid',
      reason: `the response status is ${reasonCode(response.status)}`,
      meta,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(
      parts
        .filter(isOutputText)
        .map((part) => part.text)
        .join(''),
    );
  } catch {
    return { kind: 'invalid', reason: 'the response is not JSON', meta };
  }
  const parsed = TriageVerdictWireSchema.safeParse(json);
  if (!parsed.success) {
    return {
      kind: 'invalid',
      reason: `the response does not match the verdict schema: ${describeIssues(parsed.error).join('; ')}`,
      meta,
    };
  }
  return { kind: 'verdict', verdict: parsed.data, meta };
}

/** OpenAI behind the provider seam. */
export function openAITriageClient(create: CreateResponse): TriageClient {
  return {
    provider: 'openai',
    maxCallCostUsd(prompt, options) {
      const params = buildOpenAITriageParams(prompt, options);
      const tokens = promptTokenBound({
        instructions: params.instructions,
        input: params.input,
        text: params.text,
      });
      return maxCallCostUsd(
        options.model,
        'openai',
        tokens,
        params.max_output_tokens ?? DEFAULT_MAX_TOKENS,
      );
    },
    triage: (prompt, options, now) => callOpenAITriage(create, prompt, options, now),
  };
}

/**
 * The real client. The key comes from the given environment (`OPENAI_API_KEY`); retries are off
 * so that every attempt is reserved against the lifetime cap.
 */
export function createResponseFromEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CreateResponse {
  return sdkCreateResponse(new OpenAI({ apiKey: env[OPENAI_API_KEY_VARIABLE], maxRetries: 0 }));
}
