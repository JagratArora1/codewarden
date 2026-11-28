import type { CoreConfig } from '../config.js';
import type { Env } from '../env.js';
import { createFileSpendLedger, type SpendLedger, type SpendSource } from '../spend-ledger.js';
import { createMessageFromEnvironment, type CreateMessage } from './client.js';
import { withLifetimeBudget } from './lifetime-budget.js';
import {
  createResponseFromEnvironment,
  openAITriageClient,
  type CreateResponse,
} from './openai-client.js';
import { anthropicTriageClient, type TriageClient } from './provider.js';

/** Injected transports and ledger; tests pass fakes, production passes nothing. */
export interface TriageClientDeps {
  /** Anthropic transport. Default: the SDK client with credentials from the environment. */
  readonly createMessage?: CreateMessage | undefined;
  /** OpenAI transport. Default: the SDK client with `OPENAI_API_KEY` from `env`. */
  readonly createResponse?: CreateResponse | undefined;
  /** Lifetime spend ledger. Default: the file at `config.lifetime.ledgerPath`. */
  readonly ledger?: SpendLedger | undefined;
}

/**
 * The triage client for the configured provider (D77), wrapped in the lifetime cap whenever one
 * applies (always for OpenAI). Every entry point builds its client here, so none can skip the cap.
 * Call it only once `hasTriageCredentials` is true: the OpenAI SDK refuses to start without a key.
 */
export function createTriageClient(
  config: CoreConfig,
  env: Env,
  source: SpendSource,
  deps: TriageClientDeps = {},
): TriageClient {
  const base =
    config.triage.provider === 'openai'
      ? openAITriageClient(deps.createResponse ?? createResponseFromEnvironment(env))
      : anthropicTriageClient(deps.createMessage ?? createMessageFromEnvironment());
  const limitUsd = config.lifetime.budgetUsd;
  if (limitUsd === undefined) return base;
  return withLifetimeBudget(base, {
    ledger: deps.ledger ?? createFileSpendLedger({ path: config.lifetime.ledgerPath }),
    limitUsd,
    source,
  });
}
