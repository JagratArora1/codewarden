import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { Effort } from '../config.js';
import { describeIssues } from '../issues.js';
import type { TriagePrompt } from './prompt.js';
import { TriageVerdictWireSchema, type TriageVerdictWire } from './verdict.js';

/**
 * The one place codewarden calls Claude for triage (ARCHITECTURE §5, DECISIONS D36).
 *
 * It uses `client.beta.messages.create` with `output_config.format` set to the verdict schema:
 * the API constrains the output to the schema, and this module validates it again with zod.
 * `messages.parse` is not used because it throws on output that doesn't match (a refusal, a
 * response cut off at max_tokens) and discards the message, losing the usage, latency and
 * refusal category that every call must record. The beta namespace is needed for server-side
 * refusal fallbacks.
 */

export const SERVER_SIDE_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Room for adaptive thinking plus the verdict on a non-streaming request (ARCHITECTURE §5). */
export const DEFAULT_MAX_TOKENS = 16_000;

/** Models with server-side refusal fallback (claude-api skill, 2026-11-24); Haiku 5.5 has none. */
const SERVER_FALLBACK_MODELS = new Set([
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
]);
export const supportsServerFallback = (model: string): boolean => SERVER_FALLBACK_MODELS.has(model);

type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

/** The parts of a response this module reads (the SDK's `BetaMessage` satisfies it). */
export interface ApiMessage {
  readonly id: string;
  readonly model: string;
  readonly stop_reason: string | null;
  readonly stop_details: { readonly category: string | null } | null;
  readonly content: readonly { readonly type: string }[];
  readonly usage: ApiUsage;
}

export interface ApiIterationUsage {
  readonly type: string;
  readonly model?: string | null;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_creation_input_tokens?: number | null;
  readonly cache_read_input_tokens?: number | null;
}

export interface ApiUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_creation_input_tokens: number | null;
  readonly cache_read_input_tokens: number | null;
  readonly iterations: readonly ApiIterationUsage[] | null;
}

/** Sends one request. Injected, so tests use a fake and never reach the network. */
export type CreateMessage = (
  params: CreateParams,
  options?: { readonly signal?: AbortSignal },
) => Promise<ApiMessage>;

/** The real call through the official SDK. */
export function sdkCreateMessage(client: Anthropic): CreateMessage {
  return (params, options) => client.beta.messages.create(params, options);
}

export interface TriageCallOptions {
  readonly model: string;
  readonly effort: Effort;
  readonly maxTokens?: number;
  /** Server-side refusal fallback. Default: on for models that support it. */
  readonly fallbacks?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * The request body. No `temperature`, `top_p`, `top_k` or `thinking` (rejected or fixed on the
 * current models), no tools (D6), no prefill; effort is always explicit (Opus 5.5 would
 * otherwise default to medium).
 */
export function buildTriageParams(prompt: TriagePrompt, options: TriageCallOptions): CreateParams {
  const fallbacks = options.fallbacks ?? supportsServerFallback(options.model);
  return {
    model: options.model,
    max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
    system: prompt.system,
    messages: prompt.messages,
    output_config: { effort: options.effort, format: betaZodOutputFormat(TriageVerdictWireSchema) },
    ...(fallbacks ? { betas: [SERVER_SIDE_FALLBACK_BETA], fallbacks: 'default' as const } : {}),
  };
}

export interface ModelUsage {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly cacheReadInputTokens: number;
}

export interface CallMeta {
  readonly requestId: string;
  readonly requestedModel: string;
  /** `response.model`: the model that produced the answer, possibly the fallback model. */
  readonly servedModel: string;
  readonly fellBack: boolean;
  readonly stopReason: string | null;
  readonly latencyMs: number;
  /** Tokens per model, for pricing (task 2.4): one entry, or one per model when a fallback ran. */
  readonly usage: readonly ModelUsage[];
}

export type TriageCallResult =
  | { readonly kind: 'verdict'; readonly verdict: TriageVerdictWire; readonly meta: CallMeta }
  | { readonly kind: 'refusal'; readonly category: string | null; readonly meta: CallMeta }
  /** The response could not be used; `reason` never contains model output. */
  | { readonly kind: 'invalid'; readonly reason: string; readonly meta: CallMeta };

/** An API failure after the SDK's own retries, marked for the caller's retry policy. */
export class TriageApiError extends Error {
  readonly retryable: boolean;
  readonly status: number | undefined;

  constructor(message: string, retryable: boolean, status: number | undefined, cause: unknown) {
    super(message, { cause });
    this.name = 'TriageApiError';
    this.retryable = retryable;
    this.status = status;
  }
}

/** Typed SDK errors only, most specific first; anything else is a bug and propagates. */
function toTriageApiError(error: unknown): TriageApiError | undefined {
  if (error instanceof Anthropic.RateLimitError) {
    return new TriageApiError('rate limited', true, 429, error);
  }
  if (error instanceof Anthropic.InternalServerError) {
    return new TriageApiError(`server error ${String(error.status)}`, true, error.status, error);
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new TriageApiError('connection failed or timed out', true, undefined, error);
  }
  if (error instanceof Anthropic.APIError) {
    // 400, 401, 403, 404, 413, 422 and the rest: retrying the same request won't help.
    const status: unknown = error.status;
    const code = typeof status === 'number' ? status : undefined;
    return new TriageApiError(`request rejected (status ${String(code)})`, false, code, error);
  }
  return undefined;
}

function usageByModel(message: ApiMessage, requestedModel: string): ModelUsage[] {
  const iterations = message.usage.iterations ?? [];
  const entries =
    iterations.length > 0
      ? iterations.map((item) => ({
          model: item.model ?? requestedModel,
          inputTokens: item.input_tokens,
          outputTokens: item.output_tokens,
          cacheCreationInputTokens: item.cache_creation_input_tokens ?? 0,
          cacheReadInputTokens: item.cache_read_input_tokens ?? 0,
        }))
      : [
          {
            model: message.model,
            inputTokens: message.usage.input_tokens,
            outputTokens: message.usage.output_tokens,
            cacheCreationInputTokens: message.usage.cache_creation_input_tokens ?? 0,
            cacheReadInputTokens: message.usage.cache_read_input_tokens ?? 0,
          },
        ];
  const merged = new Map<string, ModelUsage>();
  for (const entry of entries) {
    const previous = merged.get(entry.model);
    merged.set(
      entry.model,
      previous === undefined
        ? entry
        : {
            model: entry.model,
            inputTokens: previous.inputTokens + entry.inputTokens,
            outputTokens: previous.outputTokens + entry.outputTokens,
            cacheCreationInputTokens:
              previous.cacheCreationInputTokens + entry.cacheCreationInputTokens,
            cacheReadInputTokens: previous.cacheReadInputTokens + entry.cacheReadInputTokens,
          },
    );
  }
  return [...merged.values()];
}

const isTextBlock = (block: {
  readonly type: string;
}): block is { readonly type: 'text'; readonly text: string } =>
  block.type === 'text' && 'text' in block && typeof block.text === 'string';

/** The answer's text: the text blocks after the last fallback switch point. */
function answerText(message: ApiMessage): string {
  const lastSwitch = message.content.findLastIndex((block) => block.type === 'fallback');
  return message.content
    .slice(lastSwitch + 1)
    .filter(isTextBlock)
    .map((block) => block.text)
    .join('');
}

/**
 * Ask Claude for one verdict. Refusals and unusable output are results, not exceptions, so
 * their usage is still recorded; API failures throw `TriageApiError`.
 */
export async function callTriage(
  create: CreateMessage,
  prompt: TriagePrompt,
  options: TriageCallOptions,
  now: () => number = () => performance.now(),
): Promise<TriageCallResult> {
  const started = now();
  let message: ApiMessage;
  try {
    message = await create(buildTriageParams(prompt, options), { signal: options.signal });
  } catch (error) {
    const mapped = toTriageApiError(error);
    if (mapped === undefined) throw error;
    throw mapped;
  }
  const meta: CallMeta = {
    requestId: message.id,
    requestedModel: options.model,
    servedModel: message.model,
    fellBack:
      message.content.some((block) => block.type === 'fallback') ||
      (message.usage.iterations ?? []).some((item) => item.type === 'fallback_message'),
    stopReason: message.stop_reason,
    latencyMs: now() - started,
    usage: usageByModel(message, options.model),
  };

  // Check for a refusal before reading any content.
  if (message.stop_reason === 'refusal') {
    return { kind: 'refusal', category: message.stop_details?.category ?? null, meta };
  }
  if (message.stop_reason === 'max_tokens') {
    return { kind: 'invalid', reason: 'the response was cut off at max_tokens', meta };
  }
  let json: unknown;
  try {
    json = JSON.parse(answerText(message));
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

/**
 * True when the environment holds Anthropic credentials. Only the two variables are checked;
 * an `ant auth login` profile (which the SDK can also use) is not detected here.
 */
export function hasAnthropicCredentials(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return (env.ANTHROPIC_API_KEY ?? '') !== '' || (env.ANTHROPIC_AUTH_TOKEN ?? '') !== '';
}

/** The real client, with credentials resolved by the SDK from the environment. */
export function createMessageFromEnvironment(): CreateMessage {
  return sdkCreateMessage(new Anthropic());
}
