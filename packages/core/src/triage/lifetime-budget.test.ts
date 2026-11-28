import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  anthropicTriageClient,
  buildFindings,
  buildTriageParams,
  buildTriagePrompt,
  callTriage,
  ConfigError,
  createFileSpendLedger,
  createTriageClient,
  hasTriageCredentials,
  LifetimeBudgetExceededError,
  lifetimeBudgetNotice,
  loadCoreConfig,
  openAITriageClient,
  triageFindings,
  TriageApiError,
  withLifetimeBudget,
  type ApiMessage,
  type CreateMessage,
  type CreateResponse,
  type Finding,
  type OpenAIApiResponse,
  type TriageClient,
} from '../index.js';

const VERDICT = JSON.stringify({
  verdict: 'true_positive',
  severity: 'high',
  exploitability: 'exploitable',
  confidence: 'high',
  reasoning: 'Input reaches the query.',
  attackScenario: null,
  fix: null,
});

/** A mocked OpenAI response with the given usage (no network). */
const openAIReply = (inputTokens = 4000, outputTokens = 1000): OpenAIApiResponse => ({
  id: 'resp_1',
  model: 'gpt-6-luna',
  status: 'completed',
  incomplete_details: null,
  output: [
    { type: 'message', content: [{ type: 'output_text', text: VERDICT }] } as { type: string },
  ],
  usage: {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: outputTokens,
  },
});
const fakeResponse =
  (reply: OpenAIApiResponse | Error = openAIReply(), calls: unknown[] = []): CreateResponse =>
  (params) => {
    calls.push(params);
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  };

const prompt = buildTriagePrompt(
  '<untrusted_pr_context>\nctx\n</untrusted_pr_context>',
  'Triage this finding.',
);
const callOptions = { model: 'gpt-6-luna', effort: 'high' as const };

let dir: string;
let root: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'codewarden-lifetime-'));
  root = join(dir, 'repo');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'app.js'), 'const q = "x" + input;\n');
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
let ledgerCount = 0;
const freshLedger = () => {
  ledgerCount += 1;
  return createFileSpendLedger({ path: join(dir, `ledger-${String(ledgerCount)}.jsonl`) });
};

const findings = (count: number): Finding[] =>
  buildFindings(
    Array.from({ length: count }, (_, i) => ({
      tool: 'semgrep' as const,
      category: 'sast' as const,
      ruleId: `rule.${String(i)}`,
      title: 'Title',
      message: 'message',
      scannerSeverity: 'high' as const,
      location: { path: 'src/app.js', startLine: 1, endLine: 1 },
      snippet: `s${String(i)}`,
      provenance: { runIndex: 0, resultIndex: i, scannerVersion: '1.0.0' },
    })),
  ).findings;

describe('withLifetimeBudget', () => {
  it('never sends a call whose worst case does not fit, and says the budget is used up', async () => {
    const calls: unknown[] = [];
    const base = openAITriageClient(fakeResponse(openAIReply(), calls));
    const estimate = base.maxCallCostUsd(prompt, callOptions);
    const client = withLifetimeBudget(base, {
      ledger: freshLedger(),
      limitUsd: estimate * 1.5,
      source: 'cli',
    });
    await client.triage(prompt, callOptions);
    // The first call settled far below its estimate, but open room is still under one estimate
    // only after enough calls; keep calling until the cap refuses.
    let refusedAt = 0;
    for (let i = 0; i < 100 && refusedAt === 0; i += 1) {
      try {
        await client.triage(prompt, callOptions);
      } catch (error) {
        expect(error).toBeInstanceOf(LifetimeBudgetExceededError);
        refusedAt = i + 2;
      }
    }
    expect(refusedAt).toBeGreaterThan(1);
    expect(calls).toHaveLength(refusedAt - 1);
    const status = await client.lifetimeBudget?.status();
    expect(status).toMatchObject({ provider: 'openai', exhausted: true, firstExhaustion: true });
    expect(status?.spentUsd).toBeLessThanOrEqual(estimate * 1.5);
  });

  it('can never be overshot, even when every call costs its full estimate', async () => {
    // A response that bills exactly the bound: every prompt token and the whole output allowance.
    const base = openAITriageClient(fakeResponse(openAIReply()));
    const estimate = base.maxCallCostUsd(prompt, callOptions);
    const worst: TriageClient = {
      ...base,
      triage: async (p, o, now) => {
        const result = await base.triage(p, o, now);
        return {
          ...result,
          meta: {
            ...result.meta,
            usage: [
              {
                model: 'gpt-6-luna',
                inputTokens: 0,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: Math.floor(((estimate - 16_000 * 0.5e-6) / 0.125) * 1e6),
                outputTokens: 16_000,
              },
            ],
          },
        };
      },
    };
    const ledger = freshLedger();
    const client = withLifetimeBudget(worst, { ledger, limitUsd: 0.03, source: 'eval' });
    let sent = 0;
    for (let i = 0; i < 8; i += 1) {
      try {
        await client.triage(prompt, callOptions);
        sent += 1;
      } catch (error) {
        expect(error).toBeInstanceOf(LifetimeBudgetExceededError);
      }
    }
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(8);
    expect((await ledger.totals('openai')).committedUsd).toBeLessThanOrEqual(0.03);
  }, 60_000);

  it('releases a rejected (4xx) call and keeps an ambiguous failure counted at its estimate', async () => {
    const ledger = freshLedger();
    const rejected = withLifetimeBudget(
      {
        ...openAITriageClient(fakeResponse()),
        triage: () => Promise.reject(new TriageApiError('rejected', false, 400, undefined)),
      },
      { ledger, limitUsd: 1, source: 'cli' },
    );
    await expect(rejected.triage(prompt, callOptions)).rejects.toBeInstanceOf(TriageApiError);
    expect((await ledger.totals('openai')).committedUsd).toBe(0);
    const timedOut = withLifetimeBudget(
      {
        ...openAITriageClient(fakeResponse()),
        triage: () => Promise.reject(new TriageApiError('timeout', true, undefined, undefined)),
      },
      { ledger, limitUsd: 1, source: 'cli' },
    );
    await expect(timedOut.triage(prompt, callOptions)).rejects.toBeInstanceOf(TriageApiError);
    expect((await ledger.totals('openai')).openReservations).toBe(1);
  });
});

describe('lifetimeBudgetNotice', () => {
  const status = { provider: 'openai' as const, limitUsd: 1, firstExhaustion: false };
  it('says the budget is used up in fixed text', () => {
    expect(
      lifetimeBudgetNotice({ ...status, spentUsd: 0.995, remainingUsd: 0.005, exhausted: true })
        ?.text,
    ).toBe(
      "codewarden's OpenAI triage budget (US$1 lifetime) is used up; findings below are unreviewed scanner output.",
    );
  });
  it('warns from 80% spent with the amount left, and is silent below', () => {
    expect(
      lifetimeBudgetNotice({ ...status, spentUsd: 0.85, remainingUsd: 0.15, exhausted: false }),
    ).toEqual({
      level: 'warning',
      text: "codewarden's OpenAI triage budget (US$1 lifetime) is 85% spent: US$0.15 left.",
    });
    expect(
      lifetimeBudgetNotice({ ...status, spentUsd: 0.79, remainingUsd: 0.21, exhausted: false }),
    ).toBeUndefined();
    expect(lifetimeBudgetNotice(undefined)).toBeUndefined();
  });
});

describe('triageFindings under the lifetime cap', () => {
  it('turns refused findings into needs_human and reports the exhausted budget', async () => {
    // Each call bills about US$0.0084 (16,000 output tokens) against a cap of US$0.02.
    const client = withLifetimeBudget(openAITriageClient(fakeResponse(openAIReply(4000, 16_000))), {
      ledger: freshLedger(),
      limitUsd: 0.02,
      source: 'worker',
    });
    const run = await triageFindings(findings(6), {
      client,
      model: 'gpt-6-luna',
      effort: 'high',
      root,
      reviewContext: { mode: 'repository', changedFiles: [] },
      maxFindings: 50,
      budgetUsd: 1,
      concurrency: 1,
    });
    const refused = run.results.filter((r) => r.note === 'the lifetime triage budget is used up');
    expect(refused.length).toBeGreaterThan(0);
    for (const result of refused) {
      expect(result.status).toBe('needs-human');
      expect(result.outcome?.verdict.verdict).toBe('needs_human');
    }
    expect(run.provider).toBe('openai');
    expect(run.lifetimeBudget).toMatchObject({ exhausted: true, firstExhaustion: true });
    expect(lifetimeBudgetNotice(run.lifetimeBudget)?.level).toBe('exhausted');
  });
});

describe('provider selection', () => {
  const key = ['sk', 'test', 'not-a-key'].join('-');

  it('defaults to Claude with no lifetime cap', () => {
    const core = loadCoreConfig({});
    expect(core.triage.provider).toBe('anthropic');
    expect(core.lifetime).toEqual({
      budgetUsd: undefined,
      ledgerPath: join(homedir(), '.codewarden', 'spend-ledger.jsonl'),
    });
    const client = createTriageClient(core, {}, 'cli', {
      createMessage: () => Promise.reject(new Error('unused')),
    });
    expect(client.provider).toBe('anthropic');
    expect(client.lifetimeBudget).toBeUndefined();
  });

  it('selects OpenAI with the cheapest model and a US$1 lifetime cap by default', () => {
    const core = loadCoreConfig({ CODEWARDEN_TRIAGE_PROVIDER: 'openai' });
    expect(core.triage).toMatchObject({ provider: 'openai', model: 'gpt-6-luna' });
    expect(core.lifetime.budgetUsd).toBe(1);
    const client = createTriageClient(core, {}, 'cli', {
      createResponse: fakeResponse(),
      ledger: freshLedger(),
    });
    expect(client.provider).toBe('openai');
    expect(client.lifetimeBudget).toBeDefined();
  });

  it('validates the OpenAI model, the cap and the ledger path', () => {
    expect(() => loadCoreConfig({ CODEWARDEN_OPENAI_MODEL: 'gpt-4o' })).toThrow(ConfigError);
    expect(() => loadCoreConfig({ CODEWARDEN_TRIAGE_PROVIDER: 'gemini' })).toThrow(ConfigError);
    expect(() => loadCoreConfig({ CODEWARDEN_SPEND_LEDGER: 'relative/ledger.jsonl' })).toThrow(
      ConfigError,
    );
    expect(() => loadCoreConfig({ CODEWARDEN_LIFETIME_BUDGET_USD: '-1' })).toThrow(ConfigError);
    expect(
      loadCoreConfig({
        CODEWARDEN_TRIAGE_PROVIDER: 'openai',
        CODEWARDEN_LIFETIME_BUDGET_USD: '0.5',
      }).lifetime.budgetUsd,
    ).toBe(0.5);
    expect(loadCoreConfig({ CODEWARDEN_LIFETIME_BUDGET_USD: '2' }).lifetime.budgetUsd).toBe(2);
  });

  it("runs triage only with the selected provider's key", () => {
    expect(hasTriageCredentials({ OPENAI_API_KEY: key }, 'anthropic')).toBe(false);
    expect(hasTriageCredentials({ OPENAI_API_KEY: key }, 'openai')).toBe(true);
    expect(hasTriageCredentials({ ANTHROPIC_API_KEY: key }, 'openai')).toBe(false);
    expect(hasTriageCredentials({ ANTHROPIC_API_KEY: key }, 'anthropic')).toBe(true);
    expect(hasTriageCredentials({ OPENAI_API_KEY: '' }, 'openai')).toBe(false);
  });
});

describe('the Anthropic path', () => {
  const reply: ApiMessage = {
    id: 'msg_1',
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    stop_details: null,
    content: [{ type: 'text', text: VERDICT } as { type: string }],
    usage: {
      input_tokens: 10,
      output_tokens: 20,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      iterations: null,
    },
  };

  it('sends exactly the same request and returns the same result through the seam', async () => {
    const sent: unknown[] = [];
    const create: CreateMessage = (params, options) => {
      sent.push({ params, options });
      return Promise.resolve(reply);
    };
    const options = { model: 'claude-opus-5-5', effort: 'high' as const };
    const now = () => 0;
    const direct = await callTriage(create, prompt, options, now);
    const seam = await anthropicTriageClient(create).triage(prompt, options, now);
    expect(seam).toEqual(direct);
    // The SDK format helper carries a parse function, so compare the bytes that are sent.
    expect(JSON.stringify(sent[1])).toBe(JSON.stringify(sent[0]));
    expect(JSON.stringify((sent[0] as { params: unknown }).params)).toBe(
      JSON.stringify(buildTriageParams(prompt, options)),
    );
  });

  it('is not wrapped or charged to the ledger when no lifetime cap is set', async () => {
    const run = await triageFindings(findings(1), {
      create: () => Promise.resolve(reply),
      model: 'claude-opus-5-5',
      effort: 'high',
      root,
      reviewContext: { mode: 'repository', changedFiles: [] },
      maxFindings: 50,
      budgetUsd: 1,
    });
    expect(run.provider).toBe('anthropic');
    expect(run).not.toHaveProperty('lifetimeBudget');
    expect(run.results[0]?.status).toBe('triaged');
  });
});
