import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FindingSchema, type Finding } from '@codewarden/core';
import type { ReviewRequest } from '@codewarden/github-app';
import type { GitHubApi } from './github.js';
import { CHECK_NAME, createGitHubActivities, mergeBase } from './github-activities.js';
import type { ScanResult, TriageResult } from './review-contract.js';
import { findingMarker, reviewMarker } from './review-render.js';
import type { StoredReport } from './scan.js';

const request: ReviewRequest = {
  deliveryId: 'delivery-1',
  installationId: 99,
  repositoryId: 42,
  repositoryFullName: 'octo-org/demo-repo',
  repositoryPrivate: true,
  pullNumber: 7,
  action: 'synchronize',
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  fromFork: false,
};
const WORKFLOW_ID = `review:42:7:${'a'.repeat(40)}`;
const BOT = 'codewarden-review[bot]';

const provenance = { runIndex: 0, resultIndex: 0, scannerVersion: '1.0.0' };
const SAST: Finding = FindingSchema.parse({
  id: '1'.repeat(32),
  category: 'sast',
  tool: 'semgrep',
  ruleId: 'codewarden.js.sql-injection',
  title: 'SQL built from request input',
  message: 'Query uses req.query. See [docs](https://evil.example/x) and ping @someone <b>now</b>.',
  scannerSeverity: 'high',
  location: { path: 'src/server.js', startLine: 12, endLine: 12 },
  cwe: [],
  owasp: [],
  inDiff: true,
  provenance,
});
const DEPENDENCY: Finding = FindingSchema.parse({
  id: '2'.repeat(32),
  category: 'dependency',
  tool: 'osv-scanner',
  ruleId: 'GHSA-xxxx-yyyy-zzzz',
  title: 'Prototype pollution in lodash',
  message: 'lodash before 4.17.21 is vulnerable.',
  scannerSeverity: 'medium',
  location: { path: 'package-lock.json', startLine: 1, endLine: 1 },
  cwe: [],
  owasp: [],
  inDiff: true,
  provenance,
  dependency: {
    ecosystem: 'npm',
    name: 'lodash',
    version: '4.17.20',
    fixedVersions: ['4.17.21'],
    advisoryIds: ['GHSA-xxxx-yyyy-zzzz'],
  },
});

const COMPLETE: ScanResult = {
  reportId: 'report.json',
  findingCount: 2,
  complete: true,
  failedScanners: [],
};
const SKIPPED: TriageResult = {
  status: 'skipped',
  triagedCount: 0,
  costUsd: 0,
  budgetExhausted: false,
};

function workspaceWith(
  findings: readonly Finding[],
  triage: object = { status: 'skipped', reason: 'no-credentials' },
) {
  const workspace = mkdtempSync(join(tmpdir(), 'codewarden-post-'));
  const report: StoredReport = {
    findings: [...findings],
    complete: true,
    failedScanners: [],
    changedFiles: [
      { path: 'src/server.js', addedLines: [{ start: 10, end: 20 }] },
      { path: 'package-lock.json', addedLines: [{ start: 50, end: 50 }] },
    ],
    diffProblems: [],
  };
  writeFileSync(join(workspace, 'report.json'), JSON.stringify(report));
  writeFileSync(join(workspace, 'secrets.json'), '[]');
  writeFileSync(join(workspace, 'triage.json'), JSON.stringify(triage));
  return workspace;
}

type Handler = (params: Readonly<Record<string, unknown>>) => unknown;

function fakeGitHub(handlers: Record<string, Handler>) {
  const calls: { route: string; params: Readonly<Record<string, unknown>> }[] = [];
  const api: GitHubApi = {
    request: (route, params) => {
      calls.push({ route, params });
      const handler = handlers[route];
      if (handler === undefined) return Promise.reject(new Error(`unexpected request ${route}`));
      try {
        return Promise.resolve({ status: 200, data: handler(params) });
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error('failed'));
      }
    },
  };
  const github = { api: () => api, appSlug: () => Promise.resolve('codewarden-review') };
  return { github, calls, routes: () => calls.map((call) => call.route) };
}

const REVIEWS = 'POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews';
const PATCH_CHECK = 'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}';
const pullListings = (
  comments: unknown[] = [],
  reviews: unknown[] = [],
): Record<string, Handler> => ({
  'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments': () => comments,
  'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews': () => reviews,
  [REVIEWS]: () => ({ id: 1 }),
  [PATCH_CHECK]: () => ({ id: 5 }),
});

describe('startCheckRun', () => {
  const LIST = 'GET /repos/{owner}/{repo}/commits/{ref}/check-runs';
  const CREATE = 'POST /repos/{owner}/{repo}/check-runs';

  it('reuses the open check run this workflow created', async () => {
    const { github, routes } = fakeGitHub({
      [LIST]: () => ({ check_runs: [{ id: 5, external_id: WORKFLOW_ID, status: 'in_progress' }] }),
    });
    expect(await createGitHubActivities({ github }).startCheckRun(request)).toEqual({
      checkRunId: 5,
    });
    expect(routes()).toEqual([LIST]);
  });

  it('creates one in progress otherwise, named and keyed by the workflow ID', async () => {
    const { github, calls } = fakeGitHub({
      [LIST]: () => ({ check_runs: [{ id: 5, external_id: WORKFLOW_ID, status: 'completed' }] }),
      [CREATE]: () => ({ id: 6, external_id: WORKFLOW_ID, status: 'in_progress' }),
    });
    expect(await createGitHubActivities({ github }).startCheckRun(request)).toEqual({
      checkRunId: 6,
    });
    expect(calls[1]?.params).toMatchObject({
      owner: 'octo-org',
      repo: 'demo-repo',
      name: CHECK_NAME,
      head_sha: request.headSha,
      status: 'in_progress',
      external_id: WORKFLOW_ID,
    });
  });
});

describe('postReview', () => {
  const post = (
    github: ReturnType<typeof fakeGitHub>['github'],
    workspace: string,
    scan = COMPLETE,
    triage = SKIPPED,
  ) =>
    createGitHubActivities({ github }).postReview({
      request,
      workspace,
      checkRunId: 5,
      scan,
      triage,
    });

  it('comments inline on added lines, lists the rest, and fails the check on a high finding', async () => {
    const fake = fakeGitHub(pullListings());
    const result = await post(fake.github, workspaceWith([SAST, DEPENDENCY]));
    expect(result).toEqual({ conclusion: 'failure', commentsPosted: 1 });
    const review = fake.calls.find((call) => call.route === REVIEWS)?.params as {
      commit_id: string;
      event: string;
      body: string;
      comments: { path: string; line: number; side: string; body: string }[];
    };
    expect(review).toMatchObject({ commit_id: request.headSha, event: 'COMMENT' });
    expect(review.comments).toHaveLength(1);
    expect(review.comments[0]).toMatchObject({ path: 'src/server.js', line: 12, side: 'RIGHT' });
    const comment = review.comments[0]?.body ?? '';
    expect(comment).toContain(findingMarker(SAST.id));
    expect(comment).toContain('triage is off');
    // Scanner text is untrusted: no link, no ping, no HTML.
    expect(comment).not.toContain('https://evil.example');
    expect(comment).not.toContain('@someone');
    expect(comment).not.toContain('<b>');
    expect(review.body).toContain(findingMarker(DEPENDENCY.id));
    expect(review.body).toContain('lodash 4.17.20; fixed in 4.17.21');
    expect(review.body).toContain(reviewMarker(WORKFLOW_ID));
    const check = fake.calls.find((call) => call.route === PATCH_CHECK)?.params;
    expect(check).toMatchObject({ check_run_id: 5, status: 'completed', conclusion: 'failure' });
  });

  it('says a fork PR was scanned only, without triage (D85)', async () => {
    const fake = fakeGitHub(pullListings());
    await post(
      fake.github,
      workspaceWith([SAST], { status: 'skipped', reason: 'fork', provider: 'openai' }),
    );
    const review = fake.calls.find((call) => call.route === REVIEWS)?.params as {
      body: string;
      comments: { body: string }[];
    };
    expect(review.comments[0]?.body).toContain(
      'pull requests from forks are scanned only, without triage',
    );
    expect(review.body).not.toContain('triage is off');
  });

  it('never repeats a finding the bot already commented on, but ignores markers from anyone else', async () => {
    const byBot = { body: `old ${findingMarker(SAST.id)}`, user: { login: BOT } };
    const byAuthor = { body: findingMarker(DEPENDENCY.id), user: { login: 'pr-author' } };
    const fake = fakeGitHub(pullListings([byBot, byAuthor]));
    const result = await post(fake.github, workspaceWith([SAST, DEPENDENCY]));
    expect(result.commentsPosted).toBe(0);
    const review = fake.calls.find((call) => call.route === REVIEWS)?.params as { body: string };
    expect(review.body).toContain(findingMarker(DEPENDENCY.id));
    expect(review.body).not.toContain(findingMarker(SAST.id));
    // Still in the head commit, so it still fails the check.
    expect(result.conclusion).toBe('failure');
  });

  it('posts no second review for the same commit when retried', async () => {
    const posted = { body: reviewMarker(WORKFLOW_ID), user: { login: BOT } };
    const fake = fakeGitHub(pullListings([], [posted]));
    await post(fake.github, workspaceWith([SAST]));
    expect(fake.routes()).not.toContain(REVIEWS);
    expect(fake.routes()).toContain(PATCH_CHECK);
  });

  it('concludes neutral when a scanner failed, and success with nothing to report', async () => {
    const incomplete = await post(fakeGitHub(pullListings()).github, workspaceWith([]), {
      ...COMPLETE,
      complete: false,
      failedScanners: ['semgrep'],
    });
    expect(incomplete.conclusion).toBe('neutral');
    const fake = fakeGitHub(pullListings());
    expect((await post(fake.github, workspaceWith([]))).conclusion).toBe('success');
    expect(fake.routes()).not.toContain(REVIEWS);
  });

  it('counts collapsed false positives without commenting on them', async () => {
    const falsePositive = {
      status: 'run',
      costUsd: 0.01,
      results: [
        {
          findingId: SAST.id,
          status: 'triaged',
          note: null,
          outcome: {
            visibility: 'collapsed',
            verdict: {
              verdict: 'false_positive',
              severity: 'info',
              exploitability: 'not_exploitable',
              confidence: 'high',
              reasoning: 'Constant input.',
            },
          },
        },
      ],
    };
    const fake = fakeGitHub(pullListings());
    const result = await post(fake.github, workspaceWith([SAST], falsePositive), COMPLETE, {
      status: 'run',
      triagedCount: 1,
      costUsd: 0.01,
      budgetExhausted: false,
    });
    expect(result).toEqual({ conclusion: 'success', commentsPosted: 0 });
    expect(fake.routes()).not.toContain(REVIEWS);
  });

  it('lists the findings in the body when GitHub refuses an inline comment line', async () => {
    let attempts = 0;
    const fake = fakeGitHub({
      ...pullListings(),
      [REVIEWS]: (params) => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('Unprocessable Entity'), { status: 422 });
        return params;
      },
    });
    const result = await post(fake.github, workspaceWith([SAST]));
    expect(result.commentsPosted).toBe(0);
    const retried = fake.calls.filter((call) => call.route === REVIEWS)[1]?.params as {
      body: string;
      comments: unknown[];
    };
    expect(retried.comments).toEqual([]);
    expect(retried.body).toContain(findingMarker(SAST.id));
  });
});

describe('audit', () => {
  it('audits creating the check run, posting the review and concluding the check run', async () => {
    const audited: { action: string; requestId?: string; details: Record<string, unknown> }[] = [];
    const audit = {
      record: (entry: { action: string; requestId?: string; details: Record<string, unknown> }) => {
        audited.push(entry);
        return Promise.resolve();
      },
    };
    const fake = fakeGitHub({
      ...pullListings(),
      'GET /repos/{owner}/{repo}/commits/{ref}/check-runs': () => ({ check_runs: [] }),
      'POST /repos/{owner}/{repo}/check-runs': () => ({
        id: 5,
        external_id: WORKFLOW_ID,
        status: 'in_progress',
      }),
    });
    const activities = createGitHubActivities({ github: fake.github, audit });
    await activities.startCheckRun(request);
    await activities.postReview({
      request,
      workspace: workspaceWith([SAST]),
      checkRunId: 5,
      scan: COMPLETE,
      triage: SKIPPED,
    });
    expect(audited.map((entry) => entry.action)).toEqual([
      'check_run.created',
      'review.posted',
      'check_run.completed',
    ]);
    expect(audited.every((entry) => entry.requestId === request.deliveryId)).toBe(true);
    expect(audited[1]?.details).toMatchObject({ inlineComments: 1, inBodyOnly: false });
    expect(audited[2]?.details).toMatchObject({ conclusion: 'failure', findings: 1 });
  });
});

describe('concludeCheckRun and mergeBase', () => {
  it('concludes a failed review with fixed text', async () => {
    const fake = fakeGitHub({ [PATCH_CHECK]: () => ({ id: 5 }) });
    await createGitHubActivities({ github: fake.github }).concludeCheckRun({
      request,
      checkRunId: 5,
      conclusion: 'neutral',
      reason: 'review-failed',
    });
    expect(fake.calls[0]?.params).toMatchObject({
      status: 'completed',
      conclusion: 'neutral',
      output: { title: 'Review failed' },
    });
  });

  it('reads the merge base from the compare API and rejects anything but a commit ID', async () => {
    const COMPARE = 'GET /repos/{owner}/{repo}/compare/{basehead}';
    const good = fakeGitHub({ [COMPARE]: () => ({ merge_base_commit: { sha: 'c'.repeat(40) } }) });
    expect(await mergeBase(good.github, request)).toBe('c'.repeat(40));
    expect(good.calls[0]?.params).toMatchObject({
      basehead: `${'b'.repeat(40)}...${'a'.repeat(40)}`,
    });
    const bad = fakeGitHub({
      [COMPARE]: () => ({ merge_base_commit: { sha: '--upload-pack=x' } }),
    });
    await expect(mergeBase(bad.github, request)).rejects.toThrow();
  });
});
