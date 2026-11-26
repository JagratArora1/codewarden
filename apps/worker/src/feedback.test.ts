import { describe, expect, it } from 'vitest';
import type { FeedbackEntry, AuditRecord } from '@codewarden/db';
import type { FeedbackRequest } from '@codewarden/github-app';
import { createFeedbackActivities, type FeedbackRecorder } from './feedback.js';
import type { GitHubApi } from './github.js';
import { findingMarker, findingMetaMarker } from './review-render.js';

const BOT = 'codewarden-review[bot]';
const FINDING = 'c'.repeat(32);
const COMMIT = 'd'.repeat(40);
const REASON = 'reason-text-never-sent-to-github';

const request: FeedbackRequest = {
  deliveryId: 'delivery-9',
  installationId: 99,
  repositoryId: 42,
  repositoryFullName: 'octo-org/demo-repo',
  pullNumber: 7,
  commentId: 5001,
  inReplyToId: 4001,
  userId: 77,
  userLogin: 'reviewer-1',
  signal: 'fp',
  reason: REASON,
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${String(status)}`);
    this.name = 'HttpError';
    this.status = status;
  }
}

interface Scenario {
  readonly parentAuthor?: string;
  readonly parentBody?: string;
  readonly parentStatus?: number;
  readonly permission?: { permission: string; role_name?: string; userId?: number } | 404;
}

function setup(scenario: Scenario = {}, withStore = true) {
  const calls: { route: string; params: Readonly<Record<string, unknown>> }[] = [];
  const stored: FeedbackEntry[] = [];
  const audited: AuditRecord[] = [];
  const api: GitHubApi = {
    request(route, params) {
      calls.push({ route, params });
      if (route === 'GET /repos/{owner}/{repo}/pulls/comments/{comment_id}') {
        if (scenario.parentStatus !== undefined) {
          return Promise.reject(new HttpError(scenario.parentStatus));
        }
        return Promise.resolve({
          status: 200,
          data: {
            id: 4001,
            body:
              scenario.parentBody ??
              `**codewarden** finding\n\n${findingMarker(FINDING)}${findingMetaMarker({ tool: 'semgrep', ruleId: 'codewarden.js.sql-injection', model: 'claude-opus-5-5' })}`,
            user: { login: scenario.parentAuthor ?? BOT },
            commit_id: 'e'.repeat(40),
            original_commit_id: COMMIT,
          },
        });
      }
      if (route === 'GET /repos/{owner}/{repo}/collaborators/{username}/permission') {
        const permission = scenario.permission ?? { permission: 'write', role_name: 'write' };
        if (permission === 404) return Promise.reject(new HttpError(404));
        return Promise.resolve({
          status: 200,
          data: {
            permission: permission.permission,
            role_name: permission.role_name,
            user: { id: permission.userId ?? 77 },
          },
        });
      }
      return Promise.resolve({ status: 201, data: {} });
    },
  };
  const store: FeedbackRecorder = {
    record(entry) {
      const duplicate = stored.some((row) => row.githubCommentId === entry.githubCommentId);
      if (!duplicate) stored.push(entry);
      return Promise.resolve(duplicate ? 'duplicate' : 'recorded');
    },
  };
  const activities = createFeedbackActivities({
    github: { api: () => api, appSlug: () => Promise.resolve('codewarden-review') },
    audit: {
      record: (entry) => {
        audited.push(entry);
        return Promise.resolve();
      },
    },
    ...(withStore ? { store } : {}),
  });
  return { activities, calls, stored, audited };
}

describe('recordFeedback', () => {
  it('stores a writer’s verdict on a codewarden comment, reacts, and audits IDs only', async () => {
    const { activities, calls, stored, audited } = setup();
    expect(await activities.recordFeedback(request)).toBe('recorded');
    expect(stored).toEqual([
      {
        findingKey: FINDING,
        githubRepoId: 42,
        repoFullName: 'octo-org/demo-repo',
        prNumber: 7,
        commitSha: COMMIT,
        githubUserId: 77,
        signal: 'fp',
        reason: REASON,
        source: 'reply',
        githubCommentId: 5001,
        tool: 'semgrep',
        ruleId: 'codewarden.js.sql-injection',
        triageModel: 'claude-opus-5-5',
      },
    ]);
    expect(calls.map((call) => call.route)).toEqual([
      'GET /repos/{owner}/{repo}/pulls/comments/{comment_id}',
      'GET /repos/{owner}/{repo}/collaborators/{username}/permission',
      'POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions',
    ]);
    expect(calls[2]?.params).toEqual({
      owner: 'octo-org',
      repo: 'demo-repo',
      comment_id: 5001,
      content: '+1',
    });
    expect(audited.map((entry) => entry.action)).toEqual([
      'feedback.recorded',
      'feedback.acknowledged',
    ]);
    expect(JSON.stringify(calls)).not.toContain(REASON);
    expect(JSON.stringify(audited)).not.toContain(REASON);
    expect(JSON.stringify(audited)).not.toContain('reviewer-1');
  });

  it('records a retried reply once', async () => {
    const { activities, stored } = setup();
    expect(await activities.recordFeedback(request)).toBe('recorded');
    expect(await activities.recordFeedback(request)).toBe('duplicate');
    expect(stored).toHaveLength(1);
  });

  it('keeps feedback on comments without a meta marker, with the rule unknown', async () => {
    const { activities, stored } = setup({ parentBody: `old comment ${findingMarker(FINDING)}` });
    expect(await activities.recordFeedback(request)).toBe('recorded');
    expect(stored[0]).toMatchObject({ tool: null, ruleId: null, triageModel: null });
  });

  it('ignores replies to comments that are not the bot’s finding comments', async () => {
    for (const scenario of [
      { parentAuthor: 'pr-author' },
      { parentBody: 'no marker here' },
      { parentBody: `${findingMarker(FINDING)} ${findingMarker('f'.repeat(32))}` },
      { parentStatus: 404 },
    ]) {
      const { activities, stored, calls, audited } = setup(scenario);
      expect(await activities.recordFeedback(request)).toBe('not-a-finding-comment');
      expect(stored).toEqual([]);
      expect(calls.some((call) => call.route.startsWith('POST'))).toBe(false);
      expect(audited).toEqual([
        expect.objectContaining({
          action: 'feedback.rejected',
          details: { commentId: 5001, githubUserId: 77, outcome: 'not-a-finding-comment' },
        }),
      ]);
    }
  });

  it('accepts write, maintain and admin, and refuses everyone else', async () => {
    for (const permission of [
      { permission: 'write', role_name: 'write' },
      { permission: 'write', role_name: 'maintain' },
      { permission: 'admin', role_name: 'admin' },
      { permission: 'write', role_name: 'custom-security-role' },
    ]) {
      expect(await setup({ permission }).activities.recordFeedback(request)).toBe('recorded');
    }
    for (const permission of [
      { permission: 'read', role_name: 'triage' },
      { permission: 'read', role_name: 'read' },
      { permission: 'none' },
      { permission: 'write', role_name: 'write', userId: 78 },
      404 as const,
    ]) {
      const { activities, stored, calls } = setup({ permission });
      expect(await activities.recordFeedback(request)).toBe('not-permitted');
      expect(stored).toEqual([]);
      expect(calls.some((call) => call.route.startsWith('POST'))).toBe(false);
    }
  });

  it('stores nothing and stays silent without a database', async () => {
    const { activities, calls } = setup({}, false);
    expect(await activities.recordFeedback(request)).toBe('no-store');
    expect(calls.some((call) => call.route.startsWith('POST'))).toBe(false);
  });

  it('lets other GitHub errors fail the activity, so Temporal retries it', async () => {
    const { activities } = setup({ parentStatus: 502 });
    await expect(activities.recordFeedback(request)).rejects.toThrow('HTTP 502');
  });
});
