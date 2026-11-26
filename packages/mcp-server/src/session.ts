import type { Finding, KnownSecret, ReviewContext, TriagedFinding } from '@codewarden/core';

/** Most findings one session remembers; the oldest are forgotten first. */
export const DEFAULT_CACHE_LIMIT = 5_000;

/**
 * What a later explain_finding needs to triage a finding the scan did not triage: the scanned
 * directory (for code windows), the review context, and the secrets the scan found (to redact
 * code windows and output). The secrets are held privately: `JSON.stringify`, spreads and
 * loggers never see them, and nothing returns them to the client.
 */
export class ScanContext {
  readonly root: string;
  readonly reviewContext: ReviewContext;
  readonly #knownSecrets: readonly KnownSecret[];

  constructor(root: string, reviewContext: ReviewContext, knownSecrets: readonly KnownSecret[]) {
    this.root = root;
    this.reviewContext = reviewContext;
    this.#knownSecrets = [...knownSecrets];
  }

  get knownSecrets(): readonly KnownSecret[] {
    return this.#knownSecrets;
  }
}

export interface CachedFinding {
  readonly finding: Finding;
  /** The triage result, when the scan (or an earlier explain_finding) triaged it. */
  readonly triage: TriagedFinding | undefined;
  /** Who produced `triage`: the scan, or explain_finding on demand. */
  readonly triagedBy: 'scan' | 'explain' | undefined;
  readonly context: ScanContext;
}

/**
 * The per-session findings cache (PLAN task 5.2): explain_finding looks findings up by ID.
 * Finding IDs are stable fingerprints, so a rescan replaces an earlier entry with the latest
 * result. Bounded, oldest first out, so a long session can't grow without limit.
 */
export class FindingCache {
  readonly limit: number;
  readonly #entries = new Map<string, CachedFinding>();

  constructor(limit: number = DEFAULT_CACHE_LIMIT) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be at least 1');
    this.limit = limit;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(findingId: string): CachedFinding | undefined {
    return this.#entries.get(findingId);
  }

  /** Remember findings (newest last); re-inserting an ID makes it the newest. */
  remember(entries: readonly CachedFinding[]): void {
    for (const entry of entries) {
      this.#entries.delete(entry.finding.id);
      this.#entries.set(entry.finding.id, entry);
    }
    for (const oldest of this.#entries.keys()) {
      if (this.#entries.size <= this.limit) break;
      this.#entries.delete(oldest);
    }
  }
}

/**
 * One MCP session: a stdio server process serves one client, so one `McpServer` instance is one
 * session. Holds the findings cache, the session's LLM spend, and a queue that runs scans and
 * triage one at a time: clients may call read-only tools in parallel, and parallel scans would
 * multiply scanner processes and race the budget.
 */
export class Session {
  readonly cache: FindingCache;
  readonly budgetUsd: number;
  #spentUsd = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(budgetUsd: number, cacheLimit?: number) {
    this.budgetUsd = budgetUsd;
    this.cache = new FindingCache(cacheLimit);
  }

  get spentUsd(): number {
    return this.#spentUsd;
  }

  get remainingUsd(): number {
    return Math.max(0, this.budgetUsd - this.#spentUsd);
  }

  record(usd: number): void {
    this.#spentUsd += usd;
  }

  /** Run `work` after every earlier queued job has settled. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }
}
