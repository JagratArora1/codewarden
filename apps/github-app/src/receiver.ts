import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createLogger, loadCoreConfig } from '@codewarden/core';
import { ActionsDispatchError } from './actions-dispatch.js';
import { createLogAuditSink, type AuditSink } from './audit.js';
import type { ReceiverConfig } from './config.js';
import { createMemoryDeliveryStore, type DeliveryStore } from './deliveries.js';
import { createMemoryReviewLimiter, type ReviewLimiter } from './limiter.js';
import { PullRequestEventSchema, shouldReview, summarisePullRequestEvent } from './events.js';
import {
  FeedbackQueueUnavailableError,
  feedbackRequestFrom,
  feedbackWorkflowId,
  PullRequestReviewCommentEventSchema,
  unavailableFeedbackStarter,
  type FeedbackStarter,
} from './feedback-request.js';
import {
  ReviewQueueUnavailableError,
  reviewRequestFrom,
  reviewWorkflowId,
  unavailableReviewStarter,
  type ReviewStarter,
} from './review-request.js';
import { verifyWebhookSignature } from './signature.js';

type Logger = ReturnType<typeof createLogger>;

/** GitHub caps webhook payloads at 25 MB; larger requests are refused before they are read. */
export const MAX_WEBHOOK_BODY_BYTES = 25 * 1024 * 1024;

/** GitHub's delivery GUID and event names; anything else is not used, logged or audited. */
const DELIVERY_ID = /^[A-Za-z0-9-]{1,64}$/u;
const EVENT_NAME = /^[a-z_]{1,64}$/u;

const ABOUT =
  'codewarden: an AI security reviewer for pull requests. This is its GitHub App webhook ' +
  'receiver; GitHub delivers pull request events to /webhooks and a review runs for each. ' +
  'Health check: /healthz. About the project: ' +
  'https://www.jagratarora.com/blog/codewarden-ai-security-reviewer\n';

export interface ReceiverDeps {
  /** Default: in-process memory (see `createMemoryDeliveryStore`). */
  readonly deliveries?: DeliveryStore;
  /** Default: none wired in, so review requests get 503 until the Temporal starter (task 4.4). */
  readonly reviews?: ReviewStarter;
  /**
   * Default: none wired in, so feedback commands get 503 (task 7.1). The Temporal starter on the
   * PC, or the `feedback.yml` dispatch in hosted mode (D83).
   */
  readonly feedback?: FeedbackStarter;
  /** Default: audit entries go to the log until the Postgres sink (task 4.3). */
  readonly audit?: AuditSink;
  /** Default: in memory, with the core config's default reviews per hour. */
  readonly limiter?: ReviewLimiter;
  readonly log?: Logger;
  /** Default `MAX_WEBHOOK_BODY_BYTES`. */
  readonly maxBodyBytes?: number;
}

const headerMatching = (c: Context, name: string, pattern: RegExp): string | undefined => {
  const value = c.req.header(name);
  return value !== undefined && pattern.test(value) ? value : undefined;
};

const errorName = (error: unknown): string => (error instanceof Error ? error.name : typeof error);

/**
 * What a failed start logs: the error's name and, for a failed Actions dispatch, the workflow
 * file and HTTP status (401 token, 403 permission, 404 repository or workflow, 422 inputs);
 * never the token, the inputs or the response body.
 */
const failureFields = (error: unknown) => ({
  error: errorName(error),
  ...(error instanceof ActionsDispatchError
    ? { workflow: error.workflow, status: error.status ?? null }
    : {}),
});

/**
 * The webhook receiver's HTTP routes. Responses carry fixed messages only: never configuration
 * values, environment values, request contents or error details.
 *
 * - `GET /`: what this service is.
 * - `GET /healthz`: liveness, plus whether webhooks are configured. Needs no secrets.
 * - `POST /webhooks`: 503 until the App credentials are set. Then, in order: bodies over the cap
 *   get 413; a missing or wrong `X-Hub-Signature-256` over the raw body gets 401 (audited); a
 *   signed request without well-formed delivery and event headers gets 400. A `ping` gets 200. A
 *   `pull_request` that should be reviewed is parsed (400 if invalid), deduped on its delivery
 *   ID (a redelivery gets 200), and handed to the review starter: 202 once the workflow is
 *   started or already exists, 503 if no review queue is available (the delivery is released so
 *   a redelivery is handled). Past the installation's hourly review limit, the delivery gets 200
 *   and an audit entry instead. A `pull_request_review_comment` that replies with a
 *   `/codewarden fp|tp <reason>` command is deduped the same way and handed to the feedback
 *   starter (202); other review comments get 200 `ignored`. Every other event is acknowledged
 *   with 200 and ignored.
 */
export function createReceiver(config: ReceiverConfig, deps: ReceiverDeps = {}): Hono {
  const log = deps.log ?? createLogger({ name: 'codewarden-receiver' });
  const deliveries = deps.deliveries ?? createMemoryDeliveryStore();
  const reviews = deps.reviews ?? unavailableReviewStarter;
  const feedback = deps.feedback ?? unavailableFeedbackStarter;
  const audit = deps.audit ?? createLogAuditSink(log);
  const limiter =
    deps.limiter ?? createMemoryReviewLimiter(loadCoreConfig({}).limits.reviewsPerHour);
  const app = new Hono();

  app.get('/', (c) => c.text(ABOUT));

  app.get('/healthz', (c) =>
    c.json({
      status: 'ok',
      webhooks: config.webhooks === 'configured' ? 'configured' : 'not configured',
    }),
  );

  app.post(
    '/webhooks',
    bodyLimit({
      maxSize: deps.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES,
      onError: (c) => c.json({ error: 'payload too large' }, 413),
    }),
    async (c) => {
      if (config.webhooks === 'not-configured') {
        return c.json({ error: 'webhooks are not configured' }, 503);
      }
      const deliveryId = headerMatching(c, 'x-github-delivery', DELIVERY_ID);
      const event = headerMatching(c, 'x-github-event', EVENT_NAME);

      // Verify on the exact bytes received, before anything parses the body.
      const rawBody = new Uint8Array(await c.req.arrayBuffer());
      const signature = c.req.header('x-hub-signature-256');
      if (!verifyWebhookSignature(config.app.webhookSecret, rawBody, signature)) {
        log.warn({ deliveryId, event }, 'webhook rejected: invalid signature');
        await audit
          .record({
            actor: 'unverified-sender',
            action: 'webhook.signature_invalid',
            ...(deliveryId === undefined ? {} : { requestId: deliveryId }),
            details: { event: event ?? null },
          })
          .catch((error: unknown) => {
            log.error({ deliveryId, error: errorName(error) }, 'audit write failed');
          });
        return c.json({ error: 'invalid signature' }, 401);
      }
      if (deliveryId === undefined || event === undefined) {
        return c.json({ error: 'missing or malformed delivery headers' }, 400);
      }
      if (event === 'ping') return c.json({ status: 'pong' }, 200);
      if (event !== 'pull_request' && event !== 'pull_request_review_comment') {
        log.info({ deliveryId, event }, 'webhook ignored');
        return c.json({ status: 'ignored' }, 200);
      }

      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody));
      } catch {
        return c.json({ error: 'malformed payload' }, 400);
      }
      if (event === 'pull_request_review_comment') return handleFeedback(c, deliveryId, json);
      const parsed = PullRequestEventSchema.safeParse(json);
      if (!parsed.success) {
        log.warn({ deliveryId, event }, 'webhook rejected: unexpected pull_request payload');
        return c.json({ error: 'malformed payload' }, 400);
      }
      if (!shouldReview(summarisePullRequestEvent(parsed.data))) {
        log.info({ deliveryId, event, action: parsed.data.action }, 'webhook ignored');
        return c.json({ status: 'ignored' }, 200);
      }

      const request = reviewRequestFrom(parsed.data, deliveryId);
      const ids = {
        deliveryId,
        installationId: request.installationId,
        repositoryId: request.repositoryId,
        pullNumber: request.pullNumber,
      };
      if (!(await deliveries.claim(deliveryId))) {
        log.info(ids, 'webhook redelivery ignored');
        return c.json({ status: 'duplicate delivery' }, 200);
      }
      const target = `${request.repositoryFullName}#${String(request.pullNumber)}`;
      try {
        if (!(await limiter.allow(request.installationId))) {
          await audit.record({
            actor: 'github',
            action: 'review.rate_limited',
            installationId: request.installationId,
            target,
            requestId: deliveryId,
            details: { workflowId: reviewWorkflowId(request) },
          });
          log.warn(ids, 'review rate-limited');
          return c.json({ status: 'rate limited' }, 200);
        }
        const result = await reviews.start(request);
        if (result === 'started') await limiter.recordStart(request.installationId);
        await audit.record({
          actor: 'github',
          action: 'review.requested',
          installationId: request.installationId,
          target,
          requestId: deliveryId,
          details: {
            workflowId: reviewWorkflowId(request),
            action: request.action,
            fromFork: request.fromFork,
            result,
          },
        });
        log.info({ ...ids, result }, 'review requested');
        const status = result === 'started' ? 'review started' : 'review already started';
        return c.json({ status }, 202);
      } catch (error) {
        await deliveries.release(deliveryId);
        if (error instanceof ReviewQueueUnavailableError) {
          log.warn(ids, 'review queue unavailable');
          return c.json({ error: 'review queue unavailable' }, 503);
        }
        log.error({ ...ids, ...failureFields(error) }, 'webhook handling failed');
        return c.json({ error: 'internal error' }, 500);
      }
    },
  );

  /**
   * A review comment: only a reply carrying a well-formed command is forwarded. Nothing from the
   * body is logged or audited; whether the parent comment is the App's and whether the user may
   * write to the repository are checked by the worker, which holds the installation token.
   */
  async function handleFeedback(c: Context, deliveryId: string, json: unknown) {
    const parsed = PullRequestReviewCommentEventSchema.safeParse(json);
    if (!parsed.success) {
      log.warn({ deliveryId }, 'webhook rejected: unexpected pull_request_review_comment payload');
      return c.json({ error: 'malformed payload' }, 400);
    }
    const outcome = feedbackRequestFrom(parsed.data, deliveryId);
    if (outcome.kind === 'ignored') {
      log.info({ deliveryId, reason: outcome.reason }, 'review comment ignored');
      return c.json({ status: 'ignored' }, 200);
    }
    const { request } = outcome;
    const ids = {
      deliveryId,
      installationId: request.installationId,
      repositoryId: request.repositoryId,
      pullNumber: request.pullNumber,
      commentId: request.commentId,
    };
    if (!(await deliveries.claim(deliveryId))) {
      log.info(ids, 'webhook redelivery ignored');
      return c.json({ status: 'duplicate delivery' }, 200);
    }
    try {
      const result = await feedback.start(request);
      await audit.record({
        actor: 'github',
        action: 'feedback.requested',
        installationId: request.installationId,
        target: `${request.repositoryFullName}#${String(request.pullNumber)}`,
        requestId: deliveryId,
        details: {
          workflowId: feedbackWorkflowId(request),
          signal: request.signal,
          githubUserId: request.userId,
          result,
        },
      });
      log.info({ ...ids, signal: request.signal, result }, 'feedback requested');
      return c.json(
        { status: result === 'started' ? 'feedback started' : 'feedback already started' },
        202,
      );
    } catch (error) {
      await deliveries.release(deliveryId);
      if (error instanceof FeedbackQueueUnavailableError) {
        log.warn(ids, 'feedback queue unavailable');
        return c.json({ error: 'feedback queue unavailable' }, 503);
      }
      log.error({ ...ids, ...failureFields(error) }, 'webhook handling failed');
      return c.json({ error: 'internal error' }, 500);
    }
  }

  return app;
}
