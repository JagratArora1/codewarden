import { z } from 'zod';
import type { FeedbackEntry } from '@codewarden/db';
import type { FeedbackRequest } from '@codewarden/github-app';
import type { FeedbackActivities, FeedbackOutcome } from './feedback-contract.js';
import { ownerAndRepo, type GitHub, type GitHubApi } from './github.js';
import { markedFindings, parseFindingMeta } from './review-render.js';
import type { AuditRecorder } from './triage.js';

/**
 * The `recordFeedback` activity (task 7.1): turns a `/codewarden fp|tp <reason>` reply into a
 * `finding_feedback` row, after two checks the receiver can't make without a token:
 *
 * 1. The parent comment was written by the App's bot and carries exactly one finding marker
 *    (markers count only in the bot's own comments, as in D53).
 * 2. The replying user has write, maintain or admin access to the repository, through
 *    `GET /repos/{owner}/{repo}/collaborators/{username}/permission`, which needs only the
 *    Metadata read permission every App has (verify against GitHub's REST docs when they change).
 *
 * A recorded reply gets a `+1` reaction. Nothing from the reply or the parent comment is
 * written back to GitHub, logged or audited; audit rows hold IDs and fixed labels.
 */

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const ParentCommentSchema = z.object({
  id: z.number().int().positive(),
  body: z.string(),
  user: z.object({ login: z.string() }).nullable(),
  commit_id: z.string().regex(COMMIT_SHA),
  original_commit_id: z.string().regex(COMMIT_SHA).optional(),
});

/**
 * `permission` is `admin`, `write`, `read` or `none`; GitHub reports `maintain` as `write` and
 * `triage` as `read` there, and the exact role in `role_name` (verify).
 */
const PermissionSchema = z.object({
  permission: z.string(),
  role_name: z.string().optional(),
  user: z.object({ id: z.number().int().positive() }).nullable(),
});
const WRITE_ROLES = new Set(['admin', 'maintain', 'write']);

/** Stores verdicts; absent when the worker runs without a database. */
export interface FeedbackRecorder {
  record(entry: FeedbackEntry): Promise<'recorded' | 'duplicate'>;
}

export interface FeedbackDeps {
  readonly github: Pick<GitHub, 'api' | 'appSlug'>;
  readonly store?: FeedbackRecorder;
  readonly audit?: AuditRecorder;
}

const isStatus = (error: unknown, status: number): boolean =>
  typeof error === 'object' && error !== null && 'status' in error && error.status === status;

/**
 * Whether `login` has write, maintain or admin access to the repository, and is still the user
 * `userId` (a login can be renamed and reused). A 404 (not a collaborator) means no.
 */
export async function hasWriteAccess(
  api: GitHubApi,
  repository: { readonly owner: string; readonly repo: string },
  login: string,
  userId: number,
): Promise<boolean> {
  let access: z.infer<typeof PermissionSchema>;
  try {
    access = PermissionSchema.parse(
      (
        await api.request('GET /repos/{owner}/{repo}/collaborators/{username}/permission', {
          ...repository,
          username: login,
        })
      ).data,
    );
  } catch (error) {
    if (isStatus(error, 404)) return false;
    throw error;
  }
  const canWrite =
    WRITE_ROLES.has(access.permission) ||
    (access.role_name !== undefined && WRITE_ROLES.has(access.role_name));
  return access.user?.id === userId && canWrite;
}

export function createFeedbackActivities(deps: FeedbackDeps): FeedbackActivities {
  return {
    async recordFeedback(request: FeedbackRequest): Promise<FeedbackOutcome> {
      const api = deps.github.api(request.installationId);
      const { owner, repo } = ownerAndRepo(request.repositoryFullName);
      const audit = (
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
              details: { commentId: request.commentId, githubUserId: request.userId, ...details },
            });
      const reject = async (outcome: FeedbackOutcome): Promise<FeedbackOutcome> => {
        await audit('feedback.rejected', { outcome });
        return outcome;
      };

      // 1. The parent must be the App's own finding comment.
      let parent: z.infer<typeof ParentCommentSchema>;
      try {
        parent = ParentCommentSchema.parse(
          (
            await api.request('GET /repos/{owner}/{repo}/pulls/comments/{comment_id}', {
              owner,
              repo,
              comment_id: request.inReplyToId,
            })
          ).data,
        );
      } catch (error) {
        if (isStatus(error, 404)) return reject('not-a-finding-comment');
        throw error;
      }
      const bot = `${await deps.github.appSlug()}[bot]`;
      const markers = [...new Set(markedFindings(parent.body))];
      const [findingKey] = markers;
      if (parent.user?.login !== bot || markers.length !== 1 || findingKey === undefined) {
        return reject('not-a-finding-comment');
      }

      // 2. Only people who can write to the repository may label findings.
      if (!(await hasWriteAccess(api, { owner, repo }, request.userLogin, request.userId))) {
        return reject('not-permitted');
      }

      if (deps.store === undefined) return 'no-store';
      const meta = parseFindingMeta(parent.body);
      const stored = await deps.store.record({
        findingKey,
        githubRepoId: request.repositoryId,
        repoFullName: request.repositoryFullName,
        prNumber: request.pullNumber,
        commitSha: parent.original_commit_id ?? parent.commit_id,
        githubUserId: request.userId,
        signal: request.signal,
        reason: request.reason,
        source: 'reply',
        githubCommentId: request.commentId,
        tool: meta?.tool ?? null,
        ruleId: meta?.ruleId ?? null,
        triageModel: meta?.model ?? null,
      });
      if (stored === 'recorded') {
        await audit('feedback.recorded', { signal: request.signal, findingId: findingKey });
      }

      // Acknowledge (idempotent: GitHub answers 200 for a reaction that already exists).
      await api.request('POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions', {
        owner,
        repo,
        comment_id: request.commentId,
        content: '+1',
      });
      if (stored === 'recorded') await audit('feedback.acknowledged', { reaction: '+1' });
      return stored;
    },
  };
}
