import OpenAI from 'openai';
import { describe, expect, it } from 'vitest';
import {
  buildOpenAITriageParams,
  buildTriagePrompt,
  callOpenAITriage,
  DEFAULT_MAX_TOKENS,
  openAITriageClient,
  priceUsage,
  SYSTEM_PROMPT,
  TriageApiError,
  type CreateResponse,
  type OpenAIApiResponse,
  type TriageVerdictWire,
} from '../index.js';

const VERDICT: TriageVerdictWire = {
  verdict: 'true_positive',
  severity: 'high',
  exploitability: 'exploitable',
  confidence: 'high',
  reasoning: 'The query parameter reaches the SQL text on line 20.',
  attackScenario: 'A crafted name parameter changes the query.',
  fix: null,
};

const prompt = buildTriagePrompt(
  '<untrusted_pr_context>\nA whole-repository scan.\n</untrusted_pr_context>',
  'Triage this finding.\n\n<untrusted_finding>\nRule: sqli\n</untrusted_finding>',
);
const options = { model: 'gpt-6-luna', effort: 'high' as const };

const response = (overrides: Partial<OpenAIApiResponse> = {}): OpenAIApiResponse => ({
  id: 'resp_1',
  model: 'gpt-6-luna',
  status: 'completed',
  incomplete_details: null,
  output: [
    { type: 'reasoning' },
    {
      type: 'message',
      content: [{ type: 'output_text', text: JSON.stringify(VERDICT) }],
    } as { type: string },
  ],
  usage: {
    input_tokens: 5000,
    input_tokens_details: { cached_tokens: 3000, cache_write_tokens: 1000 },
    output_tokens: 2000,
  },
  ...overrides,
});

const fake =
  (reply: OpenAIApiResponse | Error, sent: unknown[] = []): CreateResponse =>
  (params, callOptions) => {
    sent.push({ params, callOptions });
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  };

const message = (...content: object[]) => [{ type: 'message', content } as { type: string }];

describe('buildOpenAITriageParams', () => {
  it('sends the same system prompt and enveloped content, a strict schema and no tools', () => {
    const params = buildOpenAITriageParams(prompt, options);
    expect(params.instructions).toBe(SYSTEM_PROMPT);
    expect(params.input).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<untrusted_pr_context>\nA whole-repository scan.\n</untrusted_pr_context>',
          },
          {
            type: 'input_text',
            text: 'Triage this finding.\n\n<untrusted_finding>\nRule: sqli\n</untrusted_finding>',
          },
        ],
      },
    ]);
    expect(params.text?.format).toMatchObject({
      type: 'json_schema',
      name: 'triage_verdict',
      strict: true,
    });
    expect(params).toMatchObject({
      model: 'gpt-6-luna',
      reasoning: { effort: 'high' },
      max_output_tokens: DEFAULT_MAX_TOKENS,
      store: false,
    });
    for (const key of ['tools', 'tool_choice', 'temperature', 'top_p', 'stream']) {
      expect(params).not.toHaveProperty([key]);
    }
  });

  it('describes every verdict field as required in the JSON schema', () => {
    const format = buildOpenAITriageParams(prompt, options).text?.format;
    const schema = format !== undefined && 'schema' in format ? format.schema : {};
    expect(schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: expect.arrayContaining([
        'verdict',
        'severity',
        'exploitability',
        'confidence',
        'reasoning',
        'attackScenario',
        'fix',
      ]) as unknown,
    });
  });
});

describe('callOpenAITriage', () => {
  it('returns a schema-valid verdict with usage split into uncached, cached and written tokens', async () => {
    const sent: unknown[] = [];
    let clock = 1000;
    const result = await callOpenAITriage(fake(response(), sent), prompt, options, () => {
      clock += 250;
      return clock;
    });
    expect(result.kind).toBe('verdict');
    if (result.kind !== 'verdict') return;
    expect(result.verdict).toEqual(VERDICT);
    expect(result.meta).toEqual({
      requestId: 'resp_1',
      requestedModel: 'gpt-6-luna',
      servedModel: 'gpt-6-luna',
      fellBack: false,
      stopReason: 'completed',
      latencyMs: 250,
      usage: [
        {
          model: 'gpt-6-luna',
          inputTokens: 1000,
          outputTokens: 2000,
          cacheCreationInputTokens: 1000,
          cacheReadInputTokens: 3000,
        },
      ],
    });
    expect(sent).toHaveLength(1);
  });

  it('prices the usage at the OpenAI rates of the model the response names', async () => {
    const result = await callOpenAITriage(
      fake(response({ model: 'gpt-6-luna-2026-05-18' })),
      prompt,
      options,
    );
    const cost = priceUsage(result.meta.usage, { provider: 'openai' });
    // 1,000 uncached x $0.10 + 3,000 cached x $0.01 + 1,000 written x $0.125 + 2,000 out x $0.50.
    expect(cost.usd).toBeCloseTo((100 + 30 + 125 + 1000) / 1_000_000, 12);
    expect(cost.estimated).toBe(false);
  });

  it('reads a refusal before any content, and never keeps its text', async () => {
    const result = await callOpenAITriage(
      fake(
        response({
          output: message(
            { type: 'refusal', refusal: 'REFUSAL-TEXT' },
            { type: 'output_text', text: JSON.stringify(VERDICT) },
          ),
        }),
      ),
      prompt,
      options,
    );
    expect(result).toMatchObject({ kind: 'refusal', category: null });
    expect(result.meta.stopReason).toBe('refusal');
    expect(JSON.stringify(result)).not.toContain('REFUSAL-TEXT');
  });

  it('treats a response stopped by the content filter as a refusal', async () => {
    const result = await callOpenAITriage(
      fake(
        response({
          status: 'incomplete',
          incomplete_details: { reason: 'content_filter' },
          output: [],
        }),
      ),
      prompt,
      options,
    );
    expect(result).toMatchObject({ kind: 'refusal', category: 'content_filter' });
  });

  it('reports a response cut off at max_output_tokens as unusable, with its usage', async () => {
    const result = await callOpenAITriage(
      fake(
        response({
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: message({ type: 'output_text', text: '{"verdict":' }),
        }),
      ),
      prompt,
      options,
    );
    expect(result).toMatchObject({
      kind: 'invalid',
      reason: 'the response was cut off at max_output_tokens',
    });
    expect(result.meta.usage[0]?.outputTokens).toBe(2000);
  });

  it('reports invalid JSON and schema mismatches without echoing model text', async () => {
    const notJson = await callOpenAITriage(
      fake(response({ output: message({ type: 'output_text', text: 'MODEL-TEXT not json' }) })),
      prompt,
      options,
    );
    expect(notJson).toMatchObject({ kind: 'invalid', reason: 'the response is not JSON' });
    expect(JSON.stringify(notJson)).not.toContain('MODEL-TEXT');

    const wrongShape = await callOpenAITriage(
      fake(
        response({
          output: message({
            type: 'output_text',
            text: JSON.stringify({ ...VERDICT, verdict: 'maybe' }),
          }),
        }),
      ),
      prompt,
      options,
    );
    expect(wrongShape.kind).toBe('invalid');
    if (wrongShape.kind === 'invalid') {
      expect(wrongShape.reason).toMatch(/does not match the verdict schema: verdict/u);
    }
  });

  it('records no usage when the response reports none', async () => {
    const result = await callOpenAITriage(fake(response({ usage: undefined })), prompt, options);
    expect(result.meta.usage).toEqual([]);
  });

  it('passes the abort signal through to the SDK call', async () => {
    const sent: { callOptions?: { signal?: AbortSignal } }[] = [];
    const controller = new AbortController();
    await callOpenAITriage(
      (params, callOptions) => {
        sent.push({ callOptions });
        return Promise.resolve(response());
      },
      prompt,
      { ...options, signal: controller.signal },
    );
    expect(sent[0]?.callOptions?.signal).toBe(controller.signal);
  });

  it('maps typed SDK errors to TriageApiError and lets other errors propagate', async () => {
    const headers = new Headers();
    const limited = callOpenAITriage(
      fake(new OpenAI.RateLimitError(429, undefined, 'slow down', headers)),
      prompt,
      options,
    );
    await expect(limited).rejects.toMatchObject({
      name: 'TriageApiError',
      retryable: true,
      status: 429,
    });
    const denied = callOpenAITriage(
      fake(new OpenAI.AuthenticationError(401, undefined, 'no', headers)),
      prompt,
      options,
    );
    await expect(denied).rejects.toBeInstanceOf(TriageApiError);
    await expect(denied).rejects.toMatchObject({ retryable: false, status: 401 });
    const offline = callOpenAITriage(
      fake(new OpenAI.APIConnectionError({ message: 'offline' })),
      prompt,
      options,
    );
    await expect(offline).rejects.toMatchObject({ retryable: true, status: undefined });
    await expect(callOpenAITriage(fake(new TypeError('bug')), prompt, options)).rejects.toThrow(
      TypeError,
    );
  });
});

describe('openAITriageClient', () => {
  it('is the OpenAI provider behind the seam', async () => {
    const client = openAITriageClient(fake(response()));
    expect(client.provider).toBe('openai');
    expect(client.lifetimeBudget).toBeUndefined();
    const result = await client.triage(prompt, options);
    expect(result.kind).toBe('verdict');
  });

  it('bounds a call above its worst possible cost: every prompt byte a cache write, all output used', () => {
    const client = openAITriageClient(fake(response()));
    const params = buildOpenAITriageParams(prompt, options);
    const promptBytes = Buffer.byteLength(
      JSON.stringify({ instructions: params.instructions, input: params.input, text: params.text }),
    );
    const estimate = client.maxCallCostUsd(prompt, options);
    const worst = priceUsage(
      [
        {
          model: 'gpt-6-luna',
          inputTokens: 0,
          cacheCreationInputTokens: promptBytes,
          cacheReadInputTokens: 0,
          outputTokens: DEFAULT_MAX_TOKENS,
        },
      ],
      { provider: 'openai' },
    ).usd;
    expect(estimate).toBeGreaterThanOrEqual(worst);
    // And it stays a small amount for the default model: about one US cent per call here.
    expect(estimate).toBeLessThan(0.015);
  });
});
