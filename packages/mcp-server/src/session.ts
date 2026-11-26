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

/** Most scans one session remembers for list_findings; the oldest are forgotten first. */
export const DEFAULT_SCAN_HISTORY_LIMIT = 20;

/** One finished scan, for list_findings: its findings in result order, by ID. */
export interface ScanRecord {
  /** `scan-<n>`, numbered from 1 in each session. */
  readonly scanId: string;
  readonly mode: 'repository' | 'diff';
  readonly complete: boolean;
  /** Every finding the scan returned, most severe first. The cache holds their latest results. */
  readonly findingIds: readonly string[];
  /** For redacting what list_findings returns with the scan's secrets. */
  readonly context: ScanContext;
}

/** The session's recent scans, bounded, oldest first out. */
export class ScanHistory {
  readonly limit: number;
  readonly #records = new Map<string, ScanRecord>();
  #counter = 0;

  constructor(limit: number = DEFAULT_SCAN_HISTORY_LIMIT) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be at least 1');
    this.limit = limit;
  }

  /** Remember a scan under the next ID. */
  add(fields: Omit<ScanRecord, 'scanId'>): ScanRecord {
    this.#counter += 1;
    const record: ScanRecord = { ...fields, scanId: `scan-${String(this.#counter)}` };
    this.#records.set(record.scanId, record);
    for (const oldest of this.#records.keys()) {
      if (this.#records.size <= this.limit) break;
      this.#records.delete(oldest);
    }
    return record;
  }

  get(scanId: string): ScanRecord | undefined {
    return this.#records.get(scanId);
  }

  /** The most recent scan, if any. */
  latest(): ScanRecord | undefined {
    return [...this.#records.values()].at(-1);
  }
}

/** The client cancelled the request (or closed the connection) before it finished. */
export class RequestCancelledError extends Error {
  constructor() {
    super('The request was cancelled.');
    this.name = 'RequestCancelledError';
  }
}

/**
 * One MCP session: a stdio server process serves one client, so one `McpServer` instance is one
 * session. Holds the findings cache, the recent scans, the session's LLM spend, and a queue that
 * runs scans and triage one at a time: clients may call read-only tools in parallel, and parallel
 * scans would multiply scanner processes and race the budget.
 */
export class Session {
  readonly cache: FindingCache;
  readonly scans: ScanHistory;
  readonly budgetUsd: number;
  #spentUsd = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(budgetUsd: number, cacheLimit?: number, scanHistoryLimit?: number) {
    this.budgetUsd = budgetUsd;
    this.cache = new FindingCache(cacheLimit);
    this.scans = new ScanHistory(scanHistoryLimit);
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

  /**
   * Run `work` after every earlier queued job has settled. A job whose `signal` was aborted while
   * it waited is skipped (it rejects with `RequestCancelledError`) and never runs. Whatever a job
   * does, the queue moves on once it settles, so a failed or cancelled job never blocks the next.
   */
  exclusive<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = (): Promise<T> =>
      signal?.aborted === true ? Promise.reject(new RequestCancelledError()) : work();
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => undefined);
    return next;
  }
}
