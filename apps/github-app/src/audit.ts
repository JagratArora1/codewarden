import type { createLogger } from '@codewarden/core';

type Logger = ReturnType<typeof createLogger>;

export const AUDIT_ACTIONS = [
  'webhook.signature_invalid',
  'review.requested',
  'review.rate_limited',
  'feedback.requested',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * One row of the append-only audit log (ARCHITECTURE §4.3). Details hold IDs, counts and fixed
 * labels only: never code, payload text or secrets. The time is set by the sink.
 */
export interface AuditEntry {
  /** `github` for a verified delivery; `unverified-sender` when the signature didn't match. */
  readonly actor: 'github' | 'unverified-sender';
  readonly action: AuditAction;
  readonly installationId?: number;
  /** What the action was about, for example `owner/repo#7`. */
  readonly target?: string;
  /** The webhook's `X-GitHub-Delivery`, when it was well formed. */
  readonly requestId?: string;
  readonly details: Readonly<Record<string, string | number | boolean | null>>;
}

export interface AuditSink {
  record(entry: AuditEntry): Promise<void>;
}

/** Writes audit entries to the log until the Postgres `audit_log` sink lands (PLAN.md task 4.3). */
export function createLogAuditSink(log: Logger): AuditSink {
  return {
    record(entry) {
      log.info({ audit: entry }, 'audit');
      return Promise.resolve();
    },
  };
}
