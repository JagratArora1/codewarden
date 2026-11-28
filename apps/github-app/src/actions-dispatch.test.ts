import { createHmac } from 'node:crypto';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '@codewarden/core';
import {
  ActionsDispatchError,
  createActionsReviewStarter,
  createDispatchRequest,
  DISPATCH_RETRY_DELAY_MS,
  REVIEW_DISPATCH_REF,
  REVIEW_DISPATCH_WORKFLOW,
  ReviewDispatchInputsSchema,
  reviewDispatchInputs,
  reviewRequestFromDispatchInputs,
  type DispatchRequest,
} from './actions-dispatch.js';
import type { GitHubAppConfig } from './config.js';
import { createReceiver } from './receiver.js';
import type { ReviewRequest } from './review-request.js';

// A token-shaped test value, assembled at runtime so secret scanners stay quiet.
const TOKEN = ['github', 'pat', '11TESTONLY0000000000000000000000000000'].join('_');
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

const request: ReviewRequest = {
  deliveryId: '0a1b2c3d-0000-11ef-8000-000000000001',
  installationId: 99,
  repositoryId: 42,
  repositoryFullName: 'octo-org/demo-repo',
  repositoryPrivate: true,
  pullNumber: 7,
  action: 'synchronize',
  headSha: HEAD,
  baseSha: BASE,
  fromFork: false,
};

const DISPATCH = 'POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches';

/** A fake Octokit `request` answering each call with the next status (or throwing it). */
function fakeRequest(answers: readonly (number | Error)[]) {
  const calls: { route: string; params: Readonly<Record<string, unknown>> }[] = [];
  let index = 0;
  const send: DispatchRequest = (route, params) => {
    calls.push({ route, params });
    const answer = answers[Math.min(index, answers.length - 1)];
    index += 1;
    if (answer === undefined) return Promise.reject(new Error('no answer configured'));
    if (answer instanceof Error) return Promise.reject(answer);
    if (answer >= 400) {
      return Promise.reject(Object.assign(new Error(`HTTP ${String(answer)}`), { status: answer }));
    }
    return Promise.resolve({ status: answer });
  };
  return { send, calls };
}

const recordWaits = (waits: number[]) => (ms: number) => {
  waits.push(ms);
  return Promise.resolve();
};

describe('review dispatch inputs', () => {
  it('carries the review request as 10 strings and back', () => {
    const inputs = reviewDispatchInputs(request);
    expect(Object.keys(inputs)).toHaveLength(10);
    expect(Object.values(inputs).every((value) => typeof value === 'string')).toBe(true);
    expect(inputs).toMatchObject({
      installation_id: '99',
      repo_id: '42',
      pr_number: '7',
      repo_private: 'true',
      from_fork: 'false',
    });
    expect(reviewRequestFromDispatchInputs(inputs)).toEqual(request);
  });

  it('drops the optional owner type, which the runner defaults', () => {
    const inputs = reviewDispatchInputs({ ...request, ownerType: 'Organization' });
    expect(reviewRequestFromDispatchInputs(inputs)).toEqual(request);
  });

  it('refuses malformed or unexpected inputs on the runner side', () => {
    const inputs = reviewDispatchInputs(request);
    const bad = [
      { ...inputs, head_sha: 'not-a-sha' },
      { ...inputs, pr_number: '7; rm -rf /' },
      { ...inputs, installation_id: '0' },
      { ...inputs, repo_full_name: 'octo-org/demo repo' },
      { ...inputs, repo_private: 'yes' },
      { ...inputs, action: 'Opened$(id)' },
      { ...inputs, extra: 'x' },
      { ...inputs, delivery_id: undefined },
    ];
    for (const candidate of bad) {
      expect(ReviewDispatchInputsSchema.safeParse(candidate).success).toBe(false);
      expect(() => reviewRequestFromDispatchInputs(candidate)).toThrow();
    }
  });
});

describe('createActionsReviewStarter', () => {
  it('dispatches review.yml on main with the request as inputs; 204 means started', async () => {
    const { send, calls } = fakeRequest([204]);
    const starter = createActionsReviewStarter({ request: send, repository: 'owner/codewarden' });
    expect(await starter.start(request)).toBe('started');
    expect(calls).toEqual([
      {
        route: DISPATCH,
        params: {
          owner: 'owner',
          repo: 'codewarden',
          workflow_id: 'review.yml',
          ref: 'main',
          inputs: reviewDispatchInputs(request),
        },
      },
    ]);
    expect([REVIEW_DISPATCH_WORKFLOW, REVIEW_DISPATCH_REF]).toEqual(['review.yml', 'main']);
  });

  it('throws a typed error with the status for a client error, without retrying', async () => {
    const waits: number[] = [];
    const { send, calls } = fakeRequest([404]);
    const starter = createActionsReviewStarter({
      request: send,
      repository: 'owner/codewarden',
      sleep: recordWaits(waits),
    });
    const error = await starter.start(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionsDispatchError);
    expect(error).toMatchObject({ status: 404 });
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('retries a server error or a lost answer once', async () => {
    for (const first of [502, new Error('socket hang up')]) {
      const waits: number[] = [];
      const { send, calls } = fakeRequest([first, 204]);
      const starter = createActionsReviewStarter({
        request: send,
        repository: 'owner/codewarden',
        sleep: recordWaits(waits),
      });
      expect(await starter.start(request)).toBe('started');
      expect(calls).toHaveLength(2);
      expect(waits).toEqual([DISPATCH_RETRY_DELAY_MS]);
    }
  });

  it('gives up when the retry fails too', async () => {
    const { send, calls } = fakeRequest([503, 503]);
    const starter = createActionsReviewStarter({
      request: send,
      repository: 'owner/codewarden',
      sleep: recordWaits([]),
    });
    await expect(starter.start(request)).rejects.toMatchObject({
      name: 'ActionsDispatchError',
      status: 503,
    });
    expect(calls).toHaveLength(2);
  });

  it('refuses an unexpected success status', async () => {
    const { send } = fakeRequest([201]);
    const starter = createActionsReviewStarter({ request: send, repository: 'owner/codewarden' });
    await expect(starter.start(request)).rejects.toMatchObject({ status: 201 });
  });
});

describe('createDispatchRequest (Octokit with a fake fetch)', () => {
  const urlOf = (input: Parameters<typeof fetch>[0]): string =>
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

  it('sends the token only in the Authorization header and returns the status', async () => {
    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      seen.push({
        url: urlOf(input),
        auth: new Headers(init?.headers).get('authorization'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const starter = createActionsReviewStarter({
      request: createDispatchRequest(TOKEN, fakeFetch),
      repository: 'owner/codewarden',
    });
    expect(await starter.start(request)).toBe('started');
    expect(seen).toEqual([
      {
        url: 'https://api.github.com/repos/owner/codewarden/actions/workflows/review.yml/dispatches',
        auth: expect.stringContaining(TOKEN) as unknown,
        body: { ref: 'main', inputs: reviewDispatchInputs(request) },
      },
    ]);
  });

  it('turns a rejection into ActionsDispatchError that holds no token', async () => {
    const fakeFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ message: 'Bad credentials' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const starter = createActionsReviewStarter({
      request: createDispatchRequest(TOKEN, fakeFetch),
      repository: 'owner/codewarden',
    });
    const error = await starter.start(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionsDispatchError);
    expect(error).toMatchObject({ status: 401 });
    expect('cause' in (error as Error)).toBe(false);
    expect(String(error)).not.toContain(TOKEN);
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });
});

describe('the receiver with the Actions backend', () => {
  const SECRET = 'test-webhook-secret-0123456789abcdef';
  const appConfig: GitHubAppConfig = {
    appId: '123456',
    privateKey: 'private-key-placeholder-not-used-by-the-receiver',
    webhookSecret: SECRET,
    port: 3000,
    temporal: { address: 'localhost:7233', namespace: 'default', taskQueue: 'codewarden-review' },
    reviewBackend: { kind: 'actions', token: TOKEN, repository: 'owner/codewarden' },
  };
  const body = JSON.stringify({
    action: 'opened',
    number: 7,
    installation: { id: 99 },
    repository: { id: 42, full_name: 'octo-org/demo-repo', private: true },
    pull_request: {
      draft: false,
      head: { sha: HEAD, repo: { id: 42 } },
      base: { sha: BASE, repo: { id: 42 } },
    },
  });
  const deliver = (app: ReturnType<typeof createReceiver>, id: string) =>
    Promise.resolve(
      app.request('/webhooks', {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': id,
          'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
        },
      }),
    );

  function receiverWith(answers: readonly (number | Error)[]) {
    const lines: string[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(chunk.toString('utf8'));
        callback();
      },
    });
    const { send, calls } = fakeRequest(answers);
    const app = createReceiver(
      { webhooks: 'configured', app: appConfig },
      {
        reviews: createActionsReviewStarter({
          request: send,
          repository: 'owner/codewarden',
          sleep: recordWaits([]),
        }),
        log: createLogger({ destination }),
      },
    );
    return { app, calls, lines };
  }

  it('answers 202 once the workflow is dispatched', async () => {
    const { app, calls } = receiverWith([204]);
    const res = await deliver(app, '0a1b2c3d-0000-11ef-8000-0000000000aa');
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'review started' });
    expect(calls).toHaveLength(1);
  });

  it('answers 500 on a failed dispatch, logs the status but no token, and releases the delivery', async () => {
    const { app, calls, lines } = receiverWith([403]);
    const id = '0a1b2c3d-0000-11ef-8000-0000000000bb';
    const res = await deliver(app, id);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal error' });
    const log = lines.join('');
    expect(log).toContain('"error":"ActionsDispatchError"');
    expect(log).toContain('"status":403');
    expect(log).not.toContain(TOKEN);
    // Released: a redelivery is handled again rather than ignored as a duplicate.
    expect((await deliver(app, id)).status).toBe(500);
    expect(calls).toHaveLength(2);
  });
});
