import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { describe, expect, it } from 'vitest';
import type { FeedbackEntry } from '@codewarden/db';
import type { FeedbackRecorder } from './feedback.js';
import type { GitHubApi } from './github.js';
import {
  ensureReactionPolling,
  reactionPollingMode,
  type CronStarter,
} from './reaction-schedule.js';
import { createReactionActivities, parseReviewTarget } from './reactions.js';
import { findingMarker, findingMetaMarker } from './review-render.js';

const BOT = 'codewarden-review[bot]';
const FINDING = 'c'.repeat(32);
const COMMIT = 'd'.repeat(40);

interface Reaction {
  readonly id: number;
  readonly content: string;
  readonly user: { id: number; login: string; type: string } | null;
}

function setup(reactions: readonly Reaction[], writers: ReadonlySet<number> = new Set([77])) {
  const routes: string[] = [];
  const stored: FeedbackEntry[] = [];
  const api: GitHubApi = {
    request(route, params) {
      routes.push(route);
      if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments') {
        return Promise.resolve({
          status: 200,
          data: [
            {
              id: 4001,
              body: `finding ${findingMarker(FINDING)}${findingMetaMarker({ tool: 'semgrep', ruleId: 'rule-a', model: undefined })}`,
              user: { login: BOT },
              commit_id: 'e'.repeat(40),
              original_commit_id: COMMIT,
            },
            {
              id: 4002,
              body: `quoted ${findingMarker('f'.repeat(32))}`,
              user: { login: 'pr-author' },
              commit_id: COMMIT,
            },
          ],
        });
      }
      if (route === 'GET /repos/{owner}/{repo}') {
        return Promise.resolve({ status: 200, data: { id: 42 } });
      }
      if (route === 'GET /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions') {
        expect(params.comment_id).toBe(4001);
        return Promise.resolve({ status: 200, data: reactions });
      }
      if (route === 'GET /repos/{owner}/{repo}/collaborators/{username}/permission') {
        const id = params.username === 'reviewer-1' ? 77 : 78;
        return Promise.resolve({
          status: 200,
          data: {
            permission: writers.has(id) ? 'write' : 'read',
            role_name: writers.has(id) ? 'write' : 'read',
            user: { id },
          },
        });
      }
      return Promise.reject(new Error(`unexpected route ${route}`));
    },
  };
  const store: FeedbackRecorder = {
    record(entry) {
      const duplicate = stored.some(
        (row) => row.source === entry.source && row.githubCommentId === entry.githubCommentId,
      );
      if (!duplicate) stored.push(entry);
      return Promise.resolve(duplicate ? 'duplicate' : 'recorded');
    },
  };
  const activities = createReactionActivities({
    github: { api: () => api, appSlug: () => Promise.resolve('codewarden-review') },
    reviewedPullRequests: () =>
      Promise.resolve([
        { installationId: 99, repositoryFullName: 'octo-org/demo-repo', pullNumber: 7 },
      ]),
    store,
  });
  return { activities, routes, stored };
}

const writer = { id: 77, login: 'reviewer-1', type: 'User' };
const reader = { id: 78, login: 'reader-1', type: 'User' };

describe('pollFeedbackReactions (task 7.2)', () => {
  it('stores thumbs up and down from writers on the bot’s finding comments, once', async () => {
    const { activities, stored, routes } = setup([
      { id: 9001, content: '+1', user: writer },
      { id: 9002, content: '-1', user: writer },
      { id: 9003, content: 'heart', user: writer },
      { id: 9004, content: '-1', user: reader },
      { id: 9005, content: '-1', user: { id: 5, login: 'other-app[bot]', type: 'Bot' } },
      { id: 9006, content: '+1', user: null },
    ]);
    expect(await activities.pollFeedbackReactions()).toEqual({
      pullRequests: 1,
      comments: 1,
      recorded: 2,
    });
    expect(stored).toEqual([
      expect.objectContaining({
        findingKey: FINDING,
        githubRepoId: 42,
        commitSha: COMMIT,
        githubUserId: 77,
        signal: 'up',
        reason: null,
        source: 'reaction',
        githubCommentId: 9001,
        ruleId: 'rule-a',
        triageModel: null,
      }),
      expect.objectContaining({ signal: 'down', githubCommentId: 9002 }),
    ]);
    expect(routes.filter((route) => route.startsWith('POST'))).toEqual([]);
    // One permission check per user per PR.
    expect(routes.filter((route) => route.endsWith('/permission'))).toHaveLength(2);
    expect((await activities.pollFeedbackReactions()).recorded).toBe(0);
  });
});

describe('parseReviewTarget', () => {
  it('reads owner/repo#N and rejects anything else', () => {
    expect(parseReviewTarget(99, 'octo-org/demo-repo#7')).toEqual({
      installationId: 99,
      repositoryFullName: 'octo-org/demo-repo',
      pullNumber: 7,
    });
    expect(parseReviewTarget(99, 'octo-org/demo-repo')).toBeUndefined();
    expect(parseReviewTarget(99, '../x#1')).toBeUndefined();
    expect(parseReviewTarget(99, 'a/b#0')).toBeUndefined();
  });
});

describe('ensureReactionPolling', () => {
  it('starts the hourly cron workflow once', async () => {
    const started: { type: string; workflowId: string; cronSchedule: string }[] = [];
    let running = false;
    const workflows: CronStarter = {
      start(type, options) {
        if (running) {
          return Promise.reject(
            new WorkflowExecutionAlreadyStartedError('already started', options.workflowId, type),
          );
        }
        running = true;
        started.push({ type, workflowId: options.workflowId, cronSchedule: options.cronSchedule });
        return Promise.resolve();
      },
    };
    expect(await ensureReactionPolling(workflows, 'queue')).toBe('started');
    expect(await ensureReactionPolling(workflows, 'queue')).toBe('already-running');
    expect(started).toEqual([
      {
        type: 'pollFeedbackReactions',
        workflowId: 'feedback-reactions',
        cronSchedule: '23 * * * *',
      },
    ]);
  });
});

describe('reactionPollingMode (D83)', () => {
  it('runs the Temporal cron only with a database and the Temporal backend', () => {
    expect(reactionPollingMode('temporal', true)).toBe('temporal-cron');
    expect(reactionPollingMode('temporal', false)).toBe('off');
    // Hosted mode: reactions.yml polls Neon, so the worker starts no cron and polls nothing.
    expect(reactionPollingMode('actions', true)).toBe('actions');
    expect(reactionPollingMode('actions', false)).toBe('actions');
  });
});
