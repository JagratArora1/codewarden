import { z } from 'zod';
import type { ReactionActivities, ReactionPollSummary } from './feedback-contract.js';
import { hasWriteAccess, type FeedbackRecorder } from './feedback.js';
import { ownerAndRepo, type GitHub, type GitHubApi } from './github.js';
import { markedFindings, parseFindingMeta } from './review-render.js';
import type { AuditRecorder } from './triage.js';

/**
 * Reaction polling (task 7.2). GitHub sends no webhook when someone reacts to a comment (the
 * webhook events reference lists no reaction event; `pull_request_review_comment` has only
 * `created`, `edited` and `deleted`), so the poll runs on a schedule (the `pollFeedbackReactions`
 * Temporal cron workflow on the PC, or `reactions.yml` running `npm run reactions:once` in hosted
 * mode, D83) and reads the 👍 and 👎 reactions on codewarden's inline comments in PRs it reviewed
 * recently (from the audit log's `review.posted` rows). A reaction from a user with write,
 * maintain or admin access becomes an `up` or `down` row in `finding_feedback`, keyed on the
 * reaction's ID, so polling again never stores it twice. Nothing is written to GitHub.
 */

/** One PR codewarden reviewed: from an audit row's installation and `owner/repo#N` target. */
export interface ReviewedPullRequest {
  readonly installationId: number;
  readonly repositoryFullName: string;
  readonly pullNumber: number;
}

export interface ReactionPollDeps {
  readonly github: Pick<GitHub, 'api' | 'appSlug'>;
  /** PRs reviewed in the polling window, newest first. */
  readonly reviewedPullRequests: () => Promise<readonly ReviewedPullRequest[]>;
  readonly store: FeedbackRecorder;
  readonly audit?: AuditRecorder;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
/** Reactions are read on PRs reviewed in the last 14 days. */
export const REACTION_POLL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Most PRs one poll visits, so a poll stays well inside the API's hourly limit. */
export const MAX_PULL_REQUESTS_PER_POLL = 50;
const SIGNALS = { '+1': 'up', '-1': 'down' } as const;
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const CommentSchema = z.object({
  id: z.number().int().positive(),
  body: z.string().nullable(),
  user: z.object({ login: z.string() }).nullable(),
  commit_id: z.string().regex(COMMIT_SHA),
  original_commit_id: z.string().regex(COMMIT_SHA).optional(),
});
const ReactionSchema = z.object({
  id: z.number().int().positive(),
  content: z.string(),
  user: z
    .object({ id: z.number().int().positive(), login: z.string(), type: z.string() })
    .nullable(),
});
const RepositorySchema = z.object({ id: z.number().int().positive() });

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

/** `owner/repo#N` from an audit row's target; undefined for anything else. */
export function parseReviewTarget(
  installationId: number,
  target: string,
): ReviewedPullRequest | undefined {
  const match = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,9})$/u.exec(target);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { installationId, repositoryFullName: match[1], pullNumber: Number(match[2]) };
}

export function createReactionActivities(deps: ReactionPollDeps): ReactionActivities {
  return {
    async pollFeedbackReactions(): Promise<ReactionPollSummary> {
      const bot = `${await deps.github.appSlug()}[bot]`;
      const pulls = (await deps.reviewedPullRequests()).slice(0, MAX_PULL_REQUESTS_PER_POLL);
      let comments = 0;
      let recorded = 0;
      for (const pull of pulls) {
        const api = deps.github.api(pull.installationId);
        const { owner, repo } = ownerAndRepo(pull.repositoryFullName);
        const ours = z
          .array(CommentSchema)
          .parse(
            await listAll(api, 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments', {
              owner,
              repo,
              pull_number: pull.pullNumber,
            }),
          )
          .flatMap((comment) => {
            const markers = [...new Set(markedFindings(comment.body ?? ''))];
            const [findingKey] = markers;
            return comment.user?.login === bot && markers.length === 1 && findingKey !== undefined
              ? [{ comment, findingKey }]
              : [];
          });
        if (ours.length === 0) continue;
        const repositoryId = RepositorySchema.parse(
          (await api.request('GET /repos/{owner}/{repo}', { owner, repo })).data,
        ).id;
        const access = new Map<number, Promise<boolean>>();
        for (const { comment, findingKey } of ours) {
          comments += 1;
          const reactions = z.array(ReactionSchema).parse(
            await listAll(api, 'GET /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions', {
              owner,
              repo,
              comment_id: comment.id,
            }),
          );
          const meta = parseFindingMeta(comment.body ?? '');
          for (const reaction of reactions) {
            const signal =
              reaction.content === '+1' || reaction.content === '-1'
                ? SIGNALS[reaction.content]
                : undefined;
            const user = reaction.user;
            if (signal === undefined || user === null || user.type === 'Bot') continue;
            let allowed = access.get(user.id);
            if (allowed === undefined) {
              allowed = hasWriteAccess(api, { owner, repo }, user.login, user.id);
              access.set(user.id, allowed);
            }
            if (!(await allowed)) continue;
            const stored = await deps.store.record({
              findingKey,
              githubRepoId: repositoryId,
              repoFullName: pull.repositoryFullName,
              prNumber: pull.pullNumber,
              commitSha: comment.original_commit_id ?? comment.commit_id,
              githubUserId: user.id,
              signal,
              reason: null,
              source: 'reaction',
              githubCommentId: reaction.id,
              tool: meta?.tool ?? null,
              ruleId: meta?.ruleId ?? null,
              triageModel: meta?.model ?? null,
            });
            if (stored === 'recorded') recorded += 1;
          }
        }
      }
      if (recorded > 0) {
        await deps.audit?.record({
          actor: 'codewarden',
          action: 'feedback.reactions_polled',
          details: { pullRequests: pulls.length, comments, recorded },
        });
      }
      return { pullRequests: pulls.length, comments, recorded };
    },
  };
}
