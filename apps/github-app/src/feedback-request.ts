import { redactText } from '@codewarden/core';
import { z } from 'zod';

/**
 * Reviewer feedback commands (task 7.1): a reply `/codewarden fp <reason>` or
 * `/codewarden tp <reason>` on a codewarden review comment. The receiver only parses and
 * forwards; the `recordFeedback` activity (in the Temporal workflow on the PC, or in
 * `npm run feedback:once` on an Actions runner in hosted mode, D83) checks that the parent comment
 * is the App's own, that the replying user may write to the repository, and stores the verdict.
 *
 * The comment body is untrusted: only the signal and a redacted, length-capped reason leave this
 * module, and neither is ever echoed back to GitHub.
 */

export const FEEDBACK_SIGNALS = ['fp', 'tp'] as const;
export type FeedbackSignal = (typeof FEEDBACK_SIGNALS)[number];

/** Longest reason accepted, in characters, before redaction. */
export const MAX_FEEDBACK_REASON = 400;
/** Longest reason stored, after redaction markers replaced any secrets (the column allows 500). */
export const MAX_STORED_REASON = 500;
/** Comment bodies longer than this are not commands; GitHub allows 65,536 characters. */
const MAX_COMMAND_BODY = 2000;

const COMMAND_PREFIX = /^\/codewarden(?:\s|$)/u;
const COMMAND = /^\/codewarden[ \t]+(fp|tp)(?::|(?=\s)|$)\s*([\s\S]*)$/u;

export const FeedbackCommandSchema = z.strictObject({
  signal: z.enum(FEEDBACK_SIGNALS),
  reason: z.string().min(1).max(MAX_FEEDBACK_REASON),
});
export type FeedbackCommand = z.infer<typeof FeedbackCommandSchema>;

export type ParsedFeedbackCommand =
  | { readonly kind: 'command'; readonly command: FeedbackCommand }
  /** Starts with `/codewarden` but doesn't follow the grammar: ignored, never answered. */
  | { readonly kind: 'invalid' }
  /** Any other comment. */
  | { readonly kind: 'not-a-command' };

/**
 * Parses a reply body strictly: `/codewarden`, then `fp` or `tp` (optionally followed by `:`),
 * then a reason of 1 to `MAX_FEEDBACK_REASON` characters. Whitespace runs in the reason become
 * single spaces and control characters are dropped; secrets in it are redacted.
 */
export function parseFeedbackCommand(body: string): ParsedFeedbackCommand {
  const trimmed = body.trim();
  if (!COMMAND_PREFIX.test(trimmed)) return { kind: 'not-a-command' };
  if (trimmed.length > MAX_COMMAND_BODY) return { kind: 'invalid' };
  const match = COMMAND.exec(trimmed);
  if (match === null) return { kind: 'invalid' };
  const reason = (match[2] ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const parsed = FeedbackCommandSchema.safeParse({ signal: match[1], reason });
  if (!parsed.success) return { kind: 'invalid' };
  const redacted = redactText(parsed.data.reason).text.slice(0, MAX_STORED_REASON);
  return { kind: 'command', command: { signal: parsed.data.signal, reason: redacted } };
}

const GITHUB_ID = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const FULL_NAME = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/u);
/** GitHub logins: letters, digits and single hyphens; `[bot]` suffixes for Apps. */
const LOGIN = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/u);

/**
 * The fields of a `pull_request_review_comment` payload that codewarden uses. The comment body
 * is read only to parse the command; titles, diffs and profiles are dropped by the parse.
 */
export const PullRequestReviewCommentEventSchema = z.object({
  action: z.string().min(1).max(64),
  installation: z.object({ id: GITHUB_ID }),
  repository: z.object({ id: GITHUB_ID, full_name: FULL_NAME }),
  pull_request: z.object({ number: GITHUB_ID }),
  comment: z.object({
    id: GITHUB_ID,
    in_reply_to_id: GITHUB_ID.optional(),
    body: z.string().max(65_536),
    user: z.object({ id: GITHUB_ID, login: LOGIN, type: z.string().max(32) }),
    /** GitHub's relation of the author to the repository (OWNER, MEMBER, COLLABORATOR, NONE, ...). */
    author_association: z.string().max(32).optional(),
  }),
});
export type PullRequestReviewCommentEvent = z.infer<typeof PullRequestReviewCommentEventSchema>;

/**
 * What the receiver hands to the `recordFeedback` workflow. The login is needed only for
 * GitHub's collaborator-permission endpoint; the worker stores the numeric user ID.
 */
export const FeedbackRequestSchema = z
  .object({
    deliveryId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/u),
    installationId: z.number().int().positive(),
    repositoryId: z.number().int().positive(),
    repositoryFullName: FULL_NAME,
    pullNumber: z.number().int().positive(),
    /** The reply carrying the command. */
    commentId: z.number().int().positive(),
    /** The comment it replies to: it must be the App's own, with a finding marker. */
    inReplyToId: z.number().int().positive(),
    userId: z.number().int().positive(),
    userLogin: LOGIN,
    signal: z.enum(FEEDBACK_SIGNALS),
    reason: z.string().min(1).max(MAX_STORED_REASON),
  })
  .strict();
export type FeedbackRequest = z.infer<typeof FeedbackRequestSchema>;

/** Why a review comment event is not a feedback command; logged as a fixed label. */
export type FeedbackIgnoredReason =
  | 'not-created'
  | 'not-a-reply'
  | 'from-a-bot'
  | 'not-a-collaborator'
  | 'not-a-command'
  | 'invalid-command';

/**
 * Only these authors' replies are forwarded (D83). In hosted mode every forwarded reply starts a
 * GitHub Actions run, and on a public repository anyone may comment; the worker still checks the
 * user's real permission, so this pre-filter only saves runs. A missing field is refused.
 */
export const FEEDBACK_AUTHOR_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'] as const;

/** Turns a parsed review-comment event into a feedback request, or says why it isn't one. */
export function feedbackRequestFrom(
  event: PullRequestReviewCommentEvent,
  deliveryId: string,
):
  | { readonly kind: 'request'; readonly request: FeedbackRequest }
  | { readonly kind: 'ignored'; readonly reason: FeedbackIgnoredReason } {
  if (event.action !== 'created') return { kind: 'ignored', reason: 'not-created' };
  const { comment } = event;
  if (comment.in_reply_to_id === undefined) return { kind: 'ignored', reason: 'not-a-reply' };
  if (comment.user.type === 'Bot' || comment.user.login.endsWith('[bot]')) {
    return { kind: 'ignored', reason: 'from-a-bot' };
  }
  if (
    !(FEEDBACK_AUTHOR_ASSOCIATIONS as readonly string[]).includes(comment.author_association ?? '')
  ) {
    return { kind: 'ignored', reason: 'not-a-collaborator' };
  }
  const parsed = parseFeedbackCommand(comment.body);
  if (parsed.kind === 'not-a-command') return { kind: 'ignored', reason: 'not-a-command' };
  if (parsed.kind === 'invalid') return { kind: 'ignored', reason: 'invalid-command' };
  return {
    kind: 'request',
    request: FeedbackRequestSchema.parse({
      deliveryId,
      installationId: event.installation.id,
      repositoryId: event.repository.id,
      repositoryFullName: event.repository.full_name,
      pullNumber: event.pull_request.number,
      commentId: comment.id,
      inReplyToId: comment.in_reply_to_id,
      userId: comment.user.id,
      userLogin: comment.user.login,
      signal: parsed.command.signal,
      reason: parsed.command.reason,
    }),
  };
}

/** One workflow per reply comment, so a redelivery or an edit can't record it twice. */
export function feedbackWorkflowId(request: FeedbackRequest): string {
  return `feedback:${String(request.repositoryId)}:${String(request.commentId)}`;
}

export type StartFeedbackResult = 'started' | 'already-started';

export interface FeedbackStarter {
  start(request: FeedbackRequest): Promise<StartFeedbackResult>;
}

/** Thrown when no feedback queue is wired in; the receiver answers 503 so GitHub can redeliver. */
export class FeedbackQueueUnavailableError extends Error {
  constructor() {
    super('the feedback queue is not available');
    this.name = 'FeedbackQueueUnavailableError';
  }
}

/** The starter used until a Temporal client is configured: every command gets a 503. */
export const unavailableFeedbackStarter: FeedbackStarter = {
  start: () => Promise.reject(new FeedbackQueueUnavailableError()),
};
