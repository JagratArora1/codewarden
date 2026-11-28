import type { TriageProvider } from '../config.js';
import { maxCallCostUsd } from '../pricing.js';
import {
  buildTriageParams,
  callTriage,
  DEFAULT_MAX_TOKENS,
  hasAnthropicCredentials,
  supportsServerFallback,
  type CreateMessage,
  type TriageCallOptions,
  type TriageCallResult,
} from './client.js';
import type { TriagePrompt } from './prompt.js';

/**
 * The provider seam (D77): the orchestrator asks "a triage model" for one verdict through this
 * interface and never sees the vendor. Each implementation sends the same system prompt and
 * enveloped, redacted content, constrains the output to the same verdict schema, validates it
 * again with zod, and reports usage per model so it can be priced.
 */
export interface TriageClient {
  readonly provider: TriageProvider;
  /**
   * An upper bound on what one call with this prompt can cost, in USD, computed before sending:
   * the lifetime cap reserves it so a single call can never take spend past the cap.
   */
  maxCallCostUsd(prompt: TriagePrompt, options: TriageCallOptions): number;
  /** One verdict. Refusals and unusable output are results; API failures throw `TriageApiError`. */
  triage(
    prompt: TriagePrompt,
    options: TriageCallOptions,
    now?: () => number,
  ): Promise<TriageCallResult>;
  /** Present when a lifetime spending cap guards this client (`withLifetimeBudget`). */
  readonly lifetimeBudget?: LifetimeBudget | undefined;
}

/** Where the lifetime budget stands, for reports and notices (D77). */
export interface LifetimeBudgetStatus {
  readonly provider: TriageProvider;
  readonly limitUsd: number;
  /** Settled spend plus open reservations, across every entry point that shares the ledger. */
  readonly spentUsd: number;
  readonly remainingUsd: number;
  /**
   * True when this client had a call refused by the cap, or the budget left is smaller than the
   * largest call this client has reserved (the next such call would be refused).
   */
  readonly exhausted: boolean;
  /** This client recorded the first refusal ever for its entry point: audit it once. */
  readonly firstExhaustion: boolean;
}

export interface LifetimeBudget {
  status(): Promise<LifetimeBudgetStatus>;
}

/**
 * Upper bound on prompt tokens for a request body: its UTF-8 byte length (a BPE token always
 * covers at least one byte, and the JSON adds quotes and escapes on top of the text) plus room for
 * the message framing the API adds.
 */
export const PROMPT_FRAMING_TOKENS = 1024;
export const promptTokenBound = (body: unknown): number =>
  Buffer.byteLength(JSON.stringify(body), 'utf8') + PROMPT_FRAMING_TOKENS;

/**
 * Claude through the Anthropic SDK: exactly the existing `callTriage`. The cost bound assumes
 * every prompt token is a cache write and the whole `max_tokens` is used; with server-side
 * fallback on, a second model may answer too, so it adds the same bound at worst-case rates.
 */
export function anthropicTriageClient(create: CreateMessage): TriageClient {
  return {
    provider: 'anthropic',
    maxCallCostUsd(prompt, options) {
      const params = buildTriageParams(prompt, options);
      const tokens = promptTokenBound({
        system: params.system,
        messages: params.messages,
        output_config: params.output_config,
      });
      const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
      const own = maxCallCostUsd(options.model, 'anthropic', tokens, maxTokens);
      const fallbacks = options.fallbacks ?? supportsServerFallback(options.model);
      // An unknown model ID prices at the worst-case rates of the Anthropic table.
      return fallbacks ? own + maxCallCostUsd('', 'anthropic', tokens, maxTokens) : own;
    },
    triage: (prompt, options, now) => callTriage(create, prompt, options, now),
  };
}

/** The variable that holds the OpenAI key; the SDK reads the same one. */
export const OPENAI_API_KEY_VARIABLE = 'OPENAI_API_KEY';

/** True when the environment holds an OpenAI API key. */
export function hasOpenAICredentials(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env[OPENAI_API_KEY_VARIABLE] ?? '') !== '';
}

/** True when the selected provider's credentials are set; triage runs only then. */
export function hasTriageCredentials(
  env: Readonly<Record<string, string | undefined>>,
  provider: TriageProvider,
): boolean {
  return provider === 'openai' ? hasOpenAICredentials(env) : hasAnthropicCredentials(env);
}

/** How each provider's missing credentials are named in messages (no values, ever). */
export const CREDENTIAL_NAMES: Readonly<Record<TriageProvider, string>> = {
  anthropic: 'ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN',
  openai: OPENAI_API_KEY_VARIABLE,
};

/** The provider's name for people: in notices, the CLI summary and the review text. */
export const PROVIDER_LABELS: Readonly<Record<TriageProvider, string>> = {
  anthropic: 'Claude',
  openai: 'OpenAI',
};
