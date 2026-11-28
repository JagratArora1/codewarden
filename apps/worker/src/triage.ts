import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createTriageClient,
  hasTriageCredentials,
  loadCoreConfig,
  triageFindings,
  type CreateMessage,
  type CreateResponse,
  type Env,
  type SpendLedger,
  type TriageRunOptions,
} from '@codewarden/core';
import type { AuditRecord, InstallationRef, UsageEntry } from '@codewarden/db';
import type { ReviewRequest } from '@codewarden/github-app';
import { WORKSPACE_LAYOUT, type TriageResult } from './review-contract.js';
import { readStoredReport } from './scan.js';

/** Triage results for `postReview` (task 4.7), next to the report in the workspace. */
export const TRIAGE_FILE = 'triage.json';

/** Writes audit rows (the Postgres sink, or the log without a database). */
export interface AuditRecorder {
  record(entry: AuditRecord): Promise<void>;
}

/** Daily budgets and the usage ledger (task 4.8); absent without a database. */
export interface UsageStore {
  budget(
    installation: InstallationRef,
  ): Promise<{ readonly dailyBudgetUsd: number; readonly spentTodayUsd: number }>;
  record(installation: InstallationRef, entry: UsageEntry): Promise<void>;
}

/** The installation row for a review: the owner comes from the repository's full name. */
export function installationOf(request: ReviewRequest): InstallationRef {
  return {
    githubInstallationId: request.installationId,
    accountLogin: request.repositoryFullName.split('/')[0] ?? request.repositoryFullName,
    accountType: request.ownerType ?? 'User',
  };
}

export interface TriageDeps {
  /** Provider credentials and the core config (provider, model, effort, limits) come from here. */
  readonly env: Env;
  /** Default: the Anthropic SDK client with credentials from `env`. */
  readonly createMessage?: CreateMessage;
  /** Default: the OpenAI SDK client with `OPENAI_API_KEY` from `env` (provider `openai`). */
  readonly createResponse?: CreateResponse;
  /** The lifetime spend ledger (D77). Default: the file at `CODEWARDEN_SPEND_LEDGER`. */
  readonly spendLedger?: SpendLedger;
  readonly logger?: TriageRunOptions['logger'];
  readonly usage?: UsageStore;
  readonly audit?: AuditRecorder;
}

/** The API answered no finding at all (overloaded, down); Temporal retries the activity. */
export class TriageUnavailableError extends Error {
  constructor() {
    super('the triage model was unavailable for every finding');
    this.name = 'TriageUnavailableError';
  }
}

/**
 * Triage activity (task 4.6): triage of the scan report by the configured provider (Claude by
 * default, OpenAI under its lifetime cap, D77), with secrets redacted from every code window.
 * For a PR from a fork (D85), or without the provider's credentials (the v0.1 trial, D38), it
 * records `skipped` and the review posts unreviewed findings. The first time the lifetime cap refuses a worker call, it writes a
 * `triage.budget_exhausted` audit row.
 */
export async function triagePullRequest(
  input: { readonly request: ReviewRequest; readonly workspace: string; readonly reportId: string },
  deps: TriageDeps,
): Promise<TriageResult> {
  const { report, secrets } = await readStoredReport(input.workspace, input.reportId);
  const out = join(input.workspace, TRIAGE_FILE);
  const core = loadCoreConfig(deps.env);
  const { provider } = core.triage;
  // Written only for OpenAI, so a Claude review's triage.json stays exactly as before (D77).
  const providerField: Readonly<Record<string, string>> =
    provider === 'anthropic' ? {} : { provider };
  // A fork's PR can come from anyone, and the installation's owner pays for triage: forks are
  // scanned only (D85). Checked first, so no model call and no budget lookup happens for them.
  if (input.request.fromFork) {
    await writeFile(
      out,
      JSON.stringify({ status: 'skipped', reason: 'fork', ...providerField }),
      'utf8',
    );
    return { status: 'skipped', triagedCount: 0, costUsd: 0, budgetExhausted: false };
  }
  if (!hasTriageCredentials(deps.env, provider)) {
    await writeFile(
      out,
      JSON.stringify({ status: 'skipped', reason: 'no-credentials', ...providerField }),
      'utf8',
    );
    return { status: 'skipped', triagedCount: 0, costUsd: 0, budgetExhausted: false };
  }

  const installation = installationOf(input.request);
  let budgetUsd = core.limits.maxCostUsdPerPr;
  if (deps.usage !== undefined) {
    const { dailyBudgetUsd, spentTodayUsd } = await deps.usage.budget(installation);
    const remaining = dailyBudgetUsd - spentTodayUsd;
    if (remaining <= 0) {
      await writeFile(
        out,
        JSON.stringify({ status: 'skipped', reason: 'daily-budget', ...providerField }),
        'utf8',
      );
      return { status: 'skipped', triagedCount: 0, costUsd: 0, budgetExhausted: true };
    }
    budgetUsd = Math.min(budgetUsd, remaining);
  }
  const run = await triageFindings(report.findings, {
    client: createTriageClient(core, deps.env, 'worker', {
      createMessage: deps.createMessage,
      createResponse: deps.createResponse,
      ledger: deps.spendLedger,
    }),
    model: core.triage.model,
    effort: core.triage.effort,
    root: join(input.workspace, WORKSPACE_LAYOUT.head),
    reviewContext: { mode: 'pull-request', changedFiles: report.changedFiles },
    knownSecrets: secrets,
    maxFindings: core.limits.maxFindingsPerPr,
    budgetUsd,
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
  });
  if (run.calls > 0) {
    const usage = run.results.flatMap((result) => result.meta?.usage ?? []);
    const sum = (pick: (u: (typeof usage)[number]) => number): number =>
      usage.reduce((total, u) => total + pick(u), 0);
    await deps.usage?.record(installation, {
      model: core.triage.model,
      inputTokens: sum((u) => u.inputTokens),
      outputTokens: sum((u) => u.outputTokens),
      cacheReadTokens: sum((u) => u.cacheReadInputTokens),
      cacheWriteTokens: sum((u) => u.cacheCreationInputTokens),
      costUsd: run.costUsd,
    });
    await deps.audit?.record({
      actor: 'codewarden',
      action: 'triage.run',
      installationId: input.request.installationId,
      target: `${input.request.repositoryFullName}#${String(input.request.pullNumber)}`,
      requestId: input.request.deliveryId,
      details: {
        ...providerField,
        model: core.triage.model,
        promptVersion: run.promptVersion,
        calls: run.calls,
        costUsd: Number(run.costUsd.toFixed(6)),
        triaged: run.results.filter((result) => result.status === 'triaged').length,
      },
    });
  }
  const lifetime = run.lifetimeBudget;
  if (lifetime?.firstExhaustion === true) {
    await deps.audit?.record({
      actor: 'codewarden',
      action: 'triage.budget_exhausted',
      installationId: input.request.installationId,
      target: `${input.request.repositoryFullName}#${String(input.request.pullNumber)}`,
      requestId: input.request.deliveryId,
      details: {
        provider: lifetime.provider,
        model: core.triage.model,
        limitUsd: lifetime.limitUsd,
        spentUsd: Number(lifetime.spentUsd.toFixed(6)),
      },
    });
  }
  const answered = run.results.filter(
    (result) => result.status === 'triaged' || result.status === 'needs-human',
  );
  if (answered.length === 0 && run.results.some((r) => r.status === 'skipped-unavailable')) {
    throw new TriageUnavailableError();
  }
  await writeFile(
    out,
    JSON.stringify({
      status: 'run',
      ...providerField,
      model: core.triage.model,
      effort: core.triage.effort,
      promptVersion: run.promptVersion,
      calls: run.calls,
      costUsd: run.costUsd,
      results: run.results.map((result) => ({
        findingId: result.finding.id,
        status: result.status,
        outcome: result.outcome ?? null,
        note: result.note ?? null,
      })),
      ...(lifetime === undefined
        ? {}
        : {
            lifetimeBudget: {
              provider: lifetime.provider,
              limitUsd: lifetime.limitUsd,
              spentUsd: lifetime.spentUsd,
              remainingUsd: lifetime.remainingUsd,
              exhausted: lifetime.exhausted,
            },
          }),
    }),
    'utf8',
  );
  return {
    status: 'run',
    triagedCount: run.results.filter((result) => result.status === 'triaged').length,
    costUsd: run.costUsd,
    budgetExhausted:
      run.results.some((result) => result.status === 'skipped-budget') ||
      lifetime?.exhausted === true,
  };
}
