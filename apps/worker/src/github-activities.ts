import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  CONFIDENCE_LEVELS,
  EXPLOITABILITY,
  isSeverityAtLeast,
  lifetimeBudgetNotice,
  PROVIDER_LABELS,
  SeveritySchema,
  TRIAGE_PROVIDERS,
  VERDICTS,
  type Severity,
  type TriageVerdict,
} from '@codewarden/core';
import { reviewWorkflowId, type ReviewRequest } from '@codewarden/github-app';
import { ownerAndRepo, type GitHub, type GitHubApi } from './github.js';
import type {
  CheckConclusion,
  CheckRun,
  ConcludeCheckRunInput,
  PostedReview,
  PostReviewInput,
} from './review-contract.js';
import {
  commentLine,
  markedFindings,
  renderCheckOutput,
  renderFindingComment,
  renderReviewBody,
  reviewMarker,
  severityOf,
  type ReviewedFinding,
  type TriageMode,
} from './review-render.js';
import { readStoredReport } from './scan.js';
import type { AuditRecorder } from './triage.js';
import { TRIAGE_FILE } from './triage.js';

/** The check run's name in the PR's checks list. */
export const CHECK_NAME = 'codewarden';
/** The title of a check run concluded after a failed review (fixed text). */
export const REVIEW_FAILED_TITLE = 'Review failed';
/** A shown finding at this severity or above fails the check run. */
export const FAIL_AT: Severity = 'high';
const MAX_INLINE_COMMENTS = 30;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export interface GitHubActivityDeps {
  readonly github: Pick<GitHub, 'api' | 'appSlug'>;
  /** Every externally visible action is audited (task 4.8). */
  readonly audit?: AuditRecorder;
}

const CheckRunSchema = z.object({
  id: z.number().int().positive(),
  external_id: z.string().nullable(),
  status: z.string(),
});
const CheckRunListSchema = z.object({ check_runs: z.array(CheckRunSchema) });
/** What `reviewCompleted` reads from each listed check run. */
const FinishedCheckRunListSchema = z.object({
  check_runs: z.array(
    z.object({
      external_id: z.string().nullable(),
      status: z.string(),
      conclusion: z.string().nullable(),
      app: z.object({ slug: z.string() }).nullable().optional(),
      output: z.object({ title: z.string().nullable().optional() }).nullable().optional(),
    }),
  ),
});
const AuthoredSchema = z.array(
  z.object({ body: z.string().nullable(), user: z.object({ login: z.string() }).nullable() }),
);
const CompareSchema = z.object({
  merge_base_commit: z.object({ sha: z.string().regex(COMMIT_SHA) }),
});

const VerdictSchema = z.object({
  verdict: z.enum(VERDICTS),
  severity: SeveritySchema,
  exploitability: z.enum(EXPLOITABILITY),
  confidence: z.enum(CONFIDENCE_LEVELS),
  reasoning: z.string(),
  attackScenario: z.string().optional(),
  fix: z.object({ summary: z.string(), patch: z.string() }).optional(),
});
const LifetimeBudgetSchema = z.object({
  provider: z.enum(TRIAGE_PROVIDERS),
  limitUsd: z.number().min(0),
  spentUsd: z.number().min(0),
  remainingUsd: z.number().min(0),
  exhausted: z.boolean(),
});
const TriageFileSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('skipped'),
    reason: z.string(),
    provider: z.enum(TRIAGE_PROVIDERS).optional(),
  }),
  z.object({
    status: z.literal('run'),
    provider: z.enum(TRIAGE_PROVIDERS).optional(),
    model: z.string().max(64).optional(),
    costUsd: z.number(),
    lifetimeBudget: LifetimeBudgetSchema.optional(),
    results: z.array(
      z.object({
        findingId: z.string(),
        status: z.string(),
        outcome: z
          .object({ verdict: VerdictSchema, visibility: z.enum(['shown', 'collapsed']) })
          .nullable(),
        note: z.string().nullable(),
      }),
    ),
  }),
]);

const toVerdict = (wire: z.infer<typeof VerdictSchema>): TriageVerdict => ({
  verdict: wire.verdict,
  severity: wire.severity,
  exploitability: wire.exploitability,
  confidence: wire.confidence,
  reasoning: wire.reasoning,
  attackScenario: wire.attackScenario,
  fix: wire.fix,
});

const isStatus = (error: unknown, status: number): boolean =>
  typeof error === 'object' && error !== null && 'status' in error && error.status === status;

async function listAll(
  api: GitHubApi,
  route: string,
  params: Readonly<Record<string, unknown>>,
): Promise<unknown[]> {
  const all: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const items = z
      .array(z.unknown())
      .parse((await api.request(route, { ...params, per_page: PAGE_SIZE, page })).data);
    all.push(...items);
    if (items.length < PAGE_SIZE) break;
  }
  return all;
}

/** The PR's merge base: the diff and the base scan use it, as GitHub's own PR diff does. */
export async function mergeBase(
  github: Pick<GitHub, 'api'>,
  request: ReviewRequest,
): Promise<string> {
  const { owner, repo } = ownerAndRepo(request.repositoryFullName);
  const { data } = await github
    .api(request.installationId)
    .request('GET /repos/{owner}/{repo}/compare/{basehead}', {
      owner,
      repo,
      basehead: `${request.baseSha}...${request.headSha}`,
      per_page: 1,
    });
  return CompareSchema.parse(data).merge_base_commit.sha;
}

export function createGitHubActivities(deps: GitHubActivityDeps) {
  const audit = (
    request: ReviewRequest,
    action: string,
    details: Readonly<Record<string, string | number | boolean | null>>,
  ): Promise<void> =>
    deps.audit === undefined
      ? Promise.resolve()
      : deps.audit.record({
          actor: 'codewarden',
          action,
          installationId: request.installationId,
          target: `${request.repositoryFullName}#${String(request.pullNumber)}`,
          requestId: request.deliveryId,
          details,
        });
  return {
    /**
     * Whether this commit's review already finished: a completed `codewarden` check run with this
     * review's ID, created by this App, that isn't a failed review's. The hosted runner (D80) uses
     * it as Temporal uses `ALLOW_DUPLICATE_FAILED_ONLY`: a finished review is not repeated, a
     * failed one may run again. Checking the App's slug means no other App's check run can stand
     * in for a review.
     */
    async reviewCompleted(request: ReviewRequest): Promise<boolean> {
      const { owner, repo } = ownerAndRepo(request.repositoryFullName);
      const externalId = reviewWorkflowId(request);
      const slug = await deps.github.appSlug();
      const listed = FinishedCheckRunListSchema.parse(
        (
          await deps.github
            .api(request.installationId)
            .request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', {
              owner,
              repo,
              ref: request.headSha,
              check_name: CHECK_NAME,
              filter: 'all',
              per_page: PAGE_SIZE,
            })
        ).data,
      );
      return listed.check_runs.some(
        (run) =>
          run.external_id === externalId &&
          run.app?.slug === slug &&
          run.status === 'completed' &&
          run.conclusion !== null &&
          !(run.conclusion === 'neutral' && run.output?.title === REVIEW_FAILED_TITLE),
      );
    },

    /** Creates the check run `in_progress`, or reuses the one this workflow already created. */
    async startCheckRun(request: ReviewRequest): Promise<CheckRun> {
      const api = deps.github.api(request.installationId);
      const { owner, repo } = ownerAndRepo(request.repositoryFullName);
      const externalId = reviewWorkflowId(request);
      const listed = CheckRunListSchema.parse(
        (
          await api.request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', {
            owner,
            repo,
            ref: request.headSha,
            check_name: CHECK_NAME,
            per_page: PAGE_SIZE,
          })
        ).data,
      );
      const open = listed.check_runs.find(
        (run) => run.external_id === externalId && run.status !== 'completed',
      );
      if (open !== undefined) return { checkRunId: open.id };
      const created = CheckRunSchema.parse(
        (
          await api.request('POST /repos/{owner}/{repo}/check-runs', {
            owner,
            repo,
            name: CHECK_NAME,
            head_sha: request.headSha,
            status: 'in_progress',
            external_id: externalId,
            output: {
              title: 'Reviewing',
              summary: 'codewarden is scanning the changes in this pull request.',
            },
          })
        ).data,
      );
      await audit(request, 'check_run.created', { checkRunId: created.id, workflowId: externalId });
      return { checkRunId: created.id };
    },

    /** Concludes the check run after a failed review, with fixed text only. */
    async concludeCheckRun(input: ConcludeCheckRunInput): Promise<void> {
      const { owner, repo } = ownerAndRepo(input.request.repositoryFullName);
      await deps.github
        .api(input.request.installationId)
        .request('PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', {
          owner,
          repo,
          check_run_id: input.checkRunId,
          status: 'completed',
          conclusion: input.conclusion,
          output: {
            title: REVIEW_FAILED_TITLE,
            summary:
              'codewarden could not finish reviewing this commit. Push a new commit to try again.',
          },
        });
      await audit(input.request, 'check_run.completed', {
        checkRunId: input.checkRunId,
        conclusion: input.conclusion,
        reason: input.reason,
      });
    },

    /**
     * Posts one PR review for the commit: inline comments on added lines, other findings in the
     * body, each marked so it is never posted twice. Markers count only in the App's own comments,
     * so nobody can silence a finding by quoting its marker. Then concludes the check run.
     */
    async postReview(input: PostReviewInput): Promise<PostedReview> {
      const { request, scan } = input;
      const api = deps.github.api(request.installationId);
      const { owner, repo } = ownerAndRepo(request.repositoryFullName);
      const workflowId = reviewWorkflowId(request);
      const { report } = await readStoredReport(input.workspace, scan.reportId);
      const triage = TriageFileSchema.parse(
        JSON.parse(await readFile(join(input.workspace, TRIAGE_FILE), 'utf8')),
      );
      const results = new Map(
        triage.status === 'run' ? triage.results.map((result) => [result.findingId, result]) : [],
      );
      const mode: TriageMode =
        triage.status === 'run'
          ? 'run'
          : triage.reason === 'daily-budget' || triage.reason === 'fork'
            ? triage.reason
            : 'no-credentials';
      const reviewer = PROVIDER_LABELS[triage.provider ?? 'anthropic'];
      // Fixed text with numbers only (D77): GitHub emails the owner about the review.
      const budgetNotice =
        triage.status === 'run'
          ? lifetimeBudgetNotice(
              triage.lifetimeBudget === undefined
                ? undefined
                : { ...triage.lifetimeBudget, firstExhaustion: false },
            )?.text
          : undefined;

      const reviewed = report.findings.map((finding) => {
        const result = results.get(finding.id);
        const outcome = result?.outcome ?? undefined;
        return {
          finding,
          verdict: outcome === undefined ? undefined : toVerdict(outcome.verdict),
          note: result?.note ?? undefined,
          collapsed: outcome?.visibility === 'collapsed',
        };
      });
      const shown: ReviewedFinding[] = reviewed.filter((item) => !item.collapsed);
      const collapsed = reviewed.length - shown.length;

      const bot = `${await deps.github.appSlug()}[bot]`;
      const pull = { owner, repo, pull_number: request.pullNumber };
      const authored = AuthoredSchema.parse([
        ...(await listAll(api, 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments', pull)),
        ...(await listAll(api, 'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews', pull)),
      ]);
      const ours = authored
        .filter((item) => item.user?.login === bot)
        .map((item) => item.body ?? '');
      const marked = new Set(ours.flatMap(markedFindings));
      const alreadyPosted = ours.some((body) => body.includes(reviewMarker(workflowId)));

      const added = new Map(report.changedFiles.map((file) => [file.path, file.addedLines]));
      const inline: { reviewed: ReviewedFinding; line: number }[] = [];
      const listed: ReviewedFinding[] = [];
      for (const item of shown.filter((entry) => !marked.has(entry.finding.id))) {
        const line = commentLine(item.finding, added.get(item.finding.location.path) ?? []);
        if (line !== undefined && inline.length < MAX_INLINE_COMMENTS) {
          inline.push({ reviewed: item, line });
        } else {
          listed.push(item);
        }
      }

      let commentsPosted = 0;
      if (!alreadyPosted && inline.length + listed.length > 0) {
        const post = (comments: typeof inline, inBody: readonly ReviewedFinding[]) =>
          api.request('POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews', {
            ...pull,
            commit_id: request.headSha,
            event: 'COMMENT',
            body: renderReviewBody({
              workflowId,
              inline: comments.map((comment) => comment.reviewed),
              listed: inBody,
              collapsed,
              triage: mode,
              budgetNotice,
            }),
            comments: comments.map(({ reviewed: item, line }) => ({
              path: item.finding.location.path,
              line,
              side: 'RIGHT',
              body: renderFindingComment(
                item,
                mode,
                triage.status === 'run' ? triage.model : undefined,
                reviewer,
              ),
            })),
          });
        let inBodyOnly = false;
        try {
          await post(inline, listed);
          commentsPosted = inline.length;
        } catch (error) {
          // GitHub refuses the whole review if any line isn't in its diff: list them instead.
          if (!isStatus(error, 422)) throw error;
          await post([], [...inline.map((comment) => comment.reviewed), ...listed]);
          inBodyOnly = true;
        }
        await audit(request, 'review.posted', {
          workflowId,
          inlineComments: commentsPosted,
          listed: inBodyOnly ? inline.length + listed.length : listed.length,
          inBodyOnly,
        });
      }

      const conclusion: CheckConclusion = !scan.complete
        ? 'neutral'
        : shown.some((item) => isSeverityAtLeast(severityOf(item), FAIL_AT))
          ? 'failure'
          : 'success';
      await api.request('PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', {
        owner,
        repo,
        check_run_id: input.checkRunId,
        status: 'completed',
        conclusion,
        output: renderCheckOutput({
          conclusion,
          scan,
          shown,
          collapsed,
          triage: mode,
          costUsd: triage.status === 'run' ? triage.costUsd : 0,
          budgetNotice,
          reviewer,
        }),
      });
      await audit(request, 'check_run.completed', {
        checkRunId: input.checkRunId,
        conclusion,
        findings: shown.length,
        collapsed,
      });
      return { conclusion, commentsPosted };
    },
  };
}
