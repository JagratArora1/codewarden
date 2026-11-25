import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createMessageFromEnvironment,
  hasAnthropicCredentials,
  loadCoreConfig,
  triageFindings,
  type CreateMessage,
  type Env,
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
  /** Anthropic credentials and the core config (model, effort, limits) come from here. */
  readonly env: Env;
  /** Default: the Anthropic SDK client with credentials from `env`. */
  readonly createMessage?: CreateMessage;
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
 * Triage activity (task 4.6): Claude triage of the scan report, with secrets redacted from every
 * code window. Without Anthropic credentials (the v0.1 trial, D38) it records `skipped` and the
 * review posts unreviewed findings.
 */
export async function triagePullRequest(
  input: { readonly request: ReviewRequest; readonly workspace: string; readonly reportId: string },
  deps: TriageDeps,
): Promise<TriageResult> {
  const { report, secrets } = await readStoredReport(input.workspace, input.reportId);
  const out = join(input.workspace, TRIAGE_FILE);
  if (!hasAnthropicCredentials(deps.env)) {
    await writeFile(out, JSON.stringify({ status: 'skipped', reason: 'no-credentials' }), 'utf8');
    return { status: 'skipped', triagedCount: 0, costUsd: 0, budgetExhausted: false };
  }

  const core = loadCoreConfig(deps.env);
  const installation = installationOf(input.request);
  let budgetUsd = core.limits.maxCostUsdPerPr;
  if (deps.usage !== undefined) {
    const { dailyBudgetUsd, spentTodayUsd } = await deps.usage.budget(installation);
    const remaining = dailyBudgetUsd - spentTodayUsd;
    if (remaining <= 0) {
      await writeFile(out, JSON.stringify({ status: 'skipped', reason: 'daily-budget' }), 'utf8');
      return { status: 'skipped', triagedCount: 0, costUsd: 0, budgetExhausted: true };
    }
    budgetUsd = Math.min(budgetUsd, remaining);
  }
  const run = await triageFindings(report.findings, {
    create: deps.createMessage ?? createMessageFromEnvironment(),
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
        model: core.triage.model,
        promptVersion: run.promptVersion,
        calls: run.calls,
        costUsd: Number(run.costUsd.toFixed(6)),
        triaged: run.results.filter((result) => result.status === 'triaged').length,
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
    }),
    'utf8',
  );
  return {
    status: 'run',
    triagedCount: run.results.filter((result) => result.status === 'triaged').length,
    costUsd: run.costUsd,
    budgetExhausted: run.results.some((result) => result.status === 'skipped-budget'),
  };
}
