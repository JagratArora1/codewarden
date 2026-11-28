import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { parseEnv, type Env } from './env.js';
import { OPENAI_TRIAGE_MODELS } from './pricing.js';

/**
 * Model defaults. IDs come from the Anthropic model table (claude-api skill, cached 2026-11-03).
 * - Triage needs the strongest reasoning, so it defaults to the current Opus.
 * - The fast model handles cheap, low-stakes text (PR summary, eval cascade experiments).
 * - The judge model grades fix acceptability in evals against a rubric.
 * Every one is configurable so the eval harness can compare precision against cost.
 */
export const DEFAULT_TRIAGE_MODEL = 'claude-opus-5-5';
export const DEFAULT_FAST_MODEL = 'claude-haiku-5-5';
export const DEFAULT_JUDGE_MODEL = 'claude-sonnet-5-5';

/**
 * Who answers triage requests (D77). Claude is the default; OpenAI is the second provider, used
 * when no Anthropic key is available, and runs under a lifetime spending cap.
 */
export const TRIAGE_PROVIDERS = ['anthropic', 'openai'] as const;
export type TriageProvider = (typeof TRIAGE_PROVIDERS)[number];

/** The cheapest current OpenAI model with structured outputs (OpenAI pricing page, 2026-11-27). */
export const DEFAULT_OPENAI_MODEL = 'gpt-6-luna';

/** The OpenAI lifetime cap when none is configured: Jagrat's hard limit for the project (D77). */
export const DEFAULT_OPENAI_LIFETIME_BUDGET_USD = 1;

/** Where the lifetime spend ledger lives by default: one file per user, shared by every checkout. */
export const defaultSpendLedgerPath = (): string =>
  join(homedir(), '.codewarden', 'spend-ledger.jsonl');

/** `output_config.effort` levels. Claude Opus 5.5 defaults to "medium" if unset, so we always set it. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const modelId = z
  .string()
  .regex(/^claude-[a-z0-9.-]+$/, 'must be a Claude model ID such as claude-opus-5-5');

const coreEnvSchema = z.object({
  CODEWARDEN_TRIAGE_PROVIDER: z.enum(TRIAGE_PROVIDERS).default('anthropic'),
  CODEWARDEN_TRIAGE_MODEL: modelId.default(DEFAULT_TRIAGE_MODEL),
  CODEWARDEN_OPENAI_MODEL: z.enum(OPENAI_TRIAGE_MODELS).default(DEFAULT_OPENAI_MODEL),
  CODEWARDEN_TRIAGE_EFFORT: z.enum(EFFORT_LEVELS).default('high'),
  CODEWARDEN_FAST_MODEL: modelId.default(DEFAULT_FAST_MODEL),
  CODEWARDEN_JUDGE_MODEL: modelId.default(DEFAULT_JUDGE_MODEL),
  CODEWARDEN_MAX_FINDINGS_PER_PR: z.coerce.number().int().min(1).max(500).default(50),
  CODEWARDEN_MAX_COST_USD_PER_PR: z.coerce.number().positive().max(100).default(1),
  CODEWARDEN_DAILY_BUDGET_USD: z.coerce.number().min(0).max(10_000).default(5),
  CODEWARDEN_REVIEWS_PER_HOUR: z.coerce.number().int().min(1).max(10_000).default(30),
  CODEWARDEN_LIFETIME_BUDGET_USD: z.coerce.number().min(0).max(10_000).optional(),
  CODEWARDEN_SPEND_LEDGER: z
    .string()
    .max(4096)
    .refine((path) => isAbsolute(path), { message: 'must be an absolute path' })
    .optional(),
  CODEWARDEN_LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
});

export interface CoreConfig {
  readonly triage: {
    /** `CODEWARDEN_TRIAGE_PROVIDER`: who answers triage requests. */
    readonly provider: TriageProvider;
    /**
     * The selected provider's triage model: `CODEWARDEN_TRIAGE_MODEL` for Anthropic,
     * `CODEWARDEN_OPENAI_MODEL` for OpenAI.
     */
    readonly model: string;
    readonly effort: Effort;
    readonly fastModel: string;
    readonly judgeModel: string;
  };
  readonly limits: {
    /** Findings beyond this count are reported untriaged, not sent to the LLM. */
    readonly maxFindingsPerPr: number;
    /** Hard stop on estimated LLM spend for one PR review. */
    readonly maxCostUsdPerPr: number;
    /** Default daily LLM spend per installation; past it, reviews post untriaged (task 4.8). */
    readonly dailyBudgetUsd: number;
    /** Default reviews started per installation per rolling hour (task 4.8). */
    readonly reviewsPerHour: number;
  };
  /** The lifetime spending cap for the selected provider (D77), shared by every entry point. */
  readonly lifetime: {
    /**
     * `CODEWARDEN_LIFETIME_BUDGET_USD`; for OpenAI it defaults to US$1. Undefined means no
     * lifetime cap (the Anthropic default), so the ledger is not used.
     */
    readonly budgetUsd: number | undefined;
    /** `CODEWARDEN_SPEND_LEDGER`: the append-only spend ledger every entry point shares. */
    readonly ledgerPath: string;
  };
  readonly logLevel: LogLevel;
}

/** Load the shared configuration from environment variables (defaults to `process.env`). */
export function loadCoreConfig(env: Env = process.env): CoreConfig {
  const parsed = parseEnv(coreEnvSchema, env);
  const provider = parsed.CODEWARDEN_TRIAGE_PROVIDER;
  return {
    triage: {
      provider,
      model:
        provider === 'openai' ? parsed.CODEWARDEN_OPENAI_MODEL : parsed.CODEWARDEN_TRIAGE_MODEL,
      effort: parsed.CODEWARDEN_TRIAGE_EFFORT,
      fastModel: parsed.CODEWARDEN_FAST_MODEL,
      judgeModel: parsed.CODEWARDEN_JUDGE_MODEL,
    },
    limits: {
      maxFindingsPerPr: parsed.CODEWARDEN_MAX_FINDINGS_PER_PR,
      maxCostUsdPerPr: parsed.CODEWARDEN_MAX_COST_USD_PER_PR,
      dailyBudgetUsd: parsed.CODEWARDEN_DAILY_BUDGET_USD,
      reviewsPerHour: parsed.CODEWARDEN_REVIEWS_PER_HOUR,
    },
    lifetime: {
      budgetUsd:
        parsed.CODEWARDEN_LIFETIME_BUDGET_USD ??
        (provider === 'openai' ? DEFAULT_OPENAI_LIFETIME_BUDGET_USD : undefined),
      ledgerPath: parsed.CODEWARDEN_SPEND_LEDGER ?? defaultSpendLedgerPath(),
    },
    logLevel: parsed.CODEWARDEN_LOG_LEVEL,
  };
}
