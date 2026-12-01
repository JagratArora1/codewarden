import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  buildTriageParams,
  buildTriagePrompt,
  callTriage,
  DEFAULT_MAX_TOKENS,
  SERVER_SIDE_FALLBACK_BETA,
  supportsServerFallback,
  TriageApiError,
  type ApiMessage,
  type CreateMessage,
  type TriageVerdictWire,
} from '../index.js';

const prompt = buildTriagePrompt(
  '<untrusted_pr_context>\nctx\n</untrusted_pr_context>',
  'Triage this finding.',
);
const OPTIONS = { model: 'claude-opus-5-5', effort: 'high' } as const;

const VERDICT: TriageVerdictWire = {
  verdict: 'true_positive',
  severity: 'high',
  exploitability: 'exploitable',
  confidence: 'high',
  reasoning: 'The name parameter reaches the SQL text at line 20.',
  attackScenario: "name=' OR 1=1 --",
  fix: null,
};

function message(overrides: Partial<ApiMessage> = {}): ApiMessage {
  return {
    id: 'msg_test',
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    stop_details: null,
    content: [
      { type: 'thinking', thinking: '', signature: 'sig' } as { type: string },
      { type: 'text', text: JSON.stringify(VERDICT) } as { type: string },
    ],
    usage: {
      input_tokens: 120,
      output_tokens: 300,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 1800,
      iterations: null,
    },
    ...overrides,
  };
}

/** A fake `create` that records what it was sent. */
function fake(response: ApiMessage | Error) {
  const calls: Parameters<CreateMessage>[] = [];
  const create: CreateMessage = (...args) => {
    calls.push(args);
    return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
  };
  return { create, calls };
}

const clock = () => {
  let t = 1000;
  return () => (t += 350);
};

describe('buildTriageParams', () => {
  it('sends the prompt, an explicit effort, the verdict schema and the fallback opt-in', () => {
    const params = buildTriageParams(prompt, OPTIONS);
    expect(params).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: DEFAULT_MAX_TOKENS,
      system: prompt.system,
      messages: prompt.messages,
      output_config: { effort: 'high', format: { type: 'json_schema' } },
      betas: [SERVER_SIDE_FALLBACK_BETA],
      fallbacks: 'default',
    });
  });

  it('sends no sampling, thinking, tools or tool_choice parameters', () => {
    const params = buildTriageParams(prompt, OPTIONS);
    for (const key of ['temperature', 'top_p', 'top_k', 'thinking', 'tools', 'tool_choice']) {
      expect(params).not.toHaveProperty(key);
    }
  });

  it('opts into fallbacks only on models that have them', () => {
    expect(supportsServerFallback('claude-sonnet-5-5')).toBe(true);
    expect(supportsServerFallback('claude-haiku-5-5')).toBe(false);
    const haiku = buildTriageParams(prompt, { model: 'claude-haiku-5-5', effort: 'low' });
    expect(haiku).not.toHaveProperty('fallbacks');
    expect(haiku).not.toHaveProperty('betas');
    expect(buildTriageParams(prompt, { ...OPTIONS, fallbacks: false })).not.toHaveProperty(
      'fallbacks',
    );
  });
});

describe('callTriage', () => {
  it('returns the validated verdict with usage, latency and the served model', async () => {
    const { create, calls } = fake(message());
    const result = await callTriage(create, prompt, OPTIONS, clock());
    expect(calls).toHaveLength(1);
    expect(result).toEqual({
      kind: 'verdict',
      verdict: VERDICT,
      meta: {
        requestId: 'msg_test',
        requestedModel: 'claude-opus-5-5',
        servedModel: 'claude-opus-5-5',
        fellBack: false,
        stopReason: 'end_turn',
        latencyMs: 350,
        usage: [
          {
            model: 'claude-opus-5-5',
            inputTokens: 120,
            outputTokens: 300,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 1800,
          },
        ],
      },
    });
  });

  it('reports a refusal with its category, before looking at the content', async () => {
    const { create } = fake(
      message({
        stop_reason: 'refusal',
        stop_details: { category: 'cyber' },
        content: [{ type: 'text', text: 'not json' } as { type: string }],
      }),
    );
    const result = await callTriage(create, prompt, OPTIONS, clock());
    expect(result).toMatchObject({
      kind: 'refusal',
      category: 'cyber',
      meta: { stopReason: 'refusal' },
    });
  });

  it('reads the answer after a fallback switch and prices each model separately', async () => {
    const { create } = fake(
      message({
        model: 'claude-opus-5',
        content: [
          { type: 'text', text: '{"partial' } as { type: string },
          {
            type: 'fallback',
            from: { model: 'claude-opus-5-5' },
            to: { model: 'claude-opus-5' },
          } as { type: string },
          { type: 'text', text: JSON.stringify(VERDICT) } as { type: string },
        ],
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          iterations: [
            { type: 'message', model: null, input_tokens: 100, output_tokens: 40 },
            {
              type: 'fallback_message',
              model: 'claude-opus-5',
              input_tokens: 110,
              output_tokens: 250,
              cache_read_input_tokens: 5,
            },
          ],
        },
      }),
    );
    const result = await callTriage(create, prompt, OPTIONS, clock());
    expect(result.kind).toBe('verdict');
    expect(result.meta).toMatchObject({ servedModel: 'claude-opus-5', fellBack: true });
    expect(result.meta.usage).toEqual([
      {
        model: 'claude-opus-5-5',
        inputTokens: 100,
        outputTokens: 40,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      },
      {
        model: 'claude-opus-5',
        inputTokens: 110,
        outputTokens: 250,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 5,
      },
    ]);
  });

  it('treats a response cut off at max_tokens as unusable', async () => {
    const { create } = fake(message({ stop_reason: 'max_tokens' }));
    expect(await callTriage(create, prompt, OPTIONS, clock())).toMatchObject({
      kind: 'invalid',
      reason: 'the response was cut off at max_tokens',
    });
  });

  it('rejects output that is not JSON without echoing it', async () => {
    const { create } = fake(
      message({ content: [{ type: 'text', text: 'MARKER-5c1e is not json' } as { type: string }] }),
    );
    const result = await callTriage(create, prompt, OPTIONS, clock());
    expect(result).toMatchObject({ kind: 'invalid', reason: 'the response is not JSON' });
    expect(JSON.stringify(result)).not.toContain('MARKER-5c1e');
  });

  it('rejects JSON that does not match the verdict schema, naming fields only', async () => {
    const bad = { ...VERDICT, verdict: 'MARKER-maybe' };
    const { create } = fake(
      message({ content: [{ type: 'text', text: JSON.stringify(bad) } as { type: string }] }),
    );
    const result = await callTriage(create, prompt, OPTIONS, clock());
    expect(result.kind).toBe('invalid');
    if (result.kind === 'invalid') {
      expect(result.reason).toMatch(/^the response does not match the verdict schema: verdict:/u);
      expect(result.reason).not.toContain('MARKER-maybe');
    }
  });
});

describe('callTriage errors', () => {
  const headers = new Headers();
  // Typed as the common base class: otherwise TypeScript infers one error subclass for every row.
  it.each<[string, InstanceType<typeof Anthropic.APIError>, boolean, number | undefined]>([
    [
      'rate limiting',
      new Anthropic.RateLimitError(429, undefined, 'rate limited', headers),
      true,
      429,
    ],
    [
      'a server error',
      new Anthropic.InternalServerError(529, undefined, 'overloaded', headers),
      true,
      529,
    ],
    [
      'a connection failure',
      new Anthropic.APIConnectionError({ message: 'reset' }),
      true,
      undefined,
    ],
    ['a bad request', new Anthropic.BadRequestError(400, undefined, 'bad', headers), false, 400],
    [
      'bad credentials',
      new Anthropic.AuthenticationError(401, undefined, 'no', headers),
      false,
      401,
    ],
  ])('marks %s as retryable=%s', async (_name, error, retryable, status) => {
    const { create } = fake(error);
    const promise = callTriage(create, prompt, OPTIONS, clock());
    await expect(promise).rejects.toBeInstanceOf(TriageApiError);
    await expect(promise).rejects.toMatchObject({ retryable, status, cause: error });
  });

  it('lets errors that are not API errors propagate (they are bugs)', async () => {
    const { create } = fake(new TypeError('bug'));
    await expect(callTriage(create, prompt, OPTIONS, clock())).rejects.toBeInstanceOf(TypeError);
  });
});
