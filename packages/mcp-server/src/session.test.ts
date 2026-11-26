import { describe, expect, it } from 'vitest';
import type { Finding } from '@codewarden/core';
import {
  FindingCache,
  RequestCancelledError,
  ScanContext,
  ScanHistory,
  Session,
  type CachedFinding,
} from './session.js';

const SECRET_VALUE = ['not', 'a', 'real', 'value', '1234'].join('-');
const context = new ScanContext('/repo', { mode: 'repository', changedFiles: [] }, [
  { ruleId: 'github-pat', value: SECRET_VALUE },
]);

const finding = (n: number): Finding => ({
  id: n.toString(16).padStart(32, '0'),
  tool: 'semgrep',
  category: 'sast',
  ruleId: 'rule',
  title: `Finding ${n}`,
  message: 'message',
  scannerSeverity: 'high',
  location: { path: 'src/app.js', startLine: n, endLine: n },
  cwe: [],
  owasp: [],
  inDiff: false,
  provenance: { runIndex: 0, resultIndex: n, scannerVersion: '1.0.0' },
});

const entry = (n: number): CachedFinding => ({
  finding: finding(n),
  triage: undefined,
  triagedBy: undefined,
  context,
});

describe('FindingCache', () => {
  it('finds remembered findings by ID', () => {
    const cache = new FindingCache();
    cache.remember([entry(1), entry(2)]);
    expect(cache.get(finding(2).id)?.finding.title).toBe('Finding 2');
    expect(cache.get(finding(3).id)).toBeUndefined();
  });

  it('forgets the oldest entries past its limit, and a re-scan refreshes an entry', () => {
    const cache = new FindingCache(3);
    cache.remember([entry(1), entry(2), entry(3)]);
    cache.remember([entry(1)]);
    cache.remember([entry(4)]);
    expect(cache.size).toBe(3);
    expect(cache.get(finding(2).id)).toBeUndefined();
    expect(cache.get(finding(1).id)).toBeDefined();
    expect(cache.get(finding(4).id)).toBeDefined();
  });

  it('replaces an entry with the latest result for the same ID', () => {
    const cache = new FindingCache();
    cache.remember([entry(1)]);
    cache.remember([{ ...entry(1), triagedBy: 'explain' }]);
    expect(cache.get(finding(1).id)?.triagedBy).toBe('explain');
    expect(cache.size).toBe(1);
  });

  it('refuses a limit below one', () => {
    expect(() => new FindingCache(0)).toThrow(RangeError);
  });
});

describe('ScanContext', () => {
  it('keeps the scan secrets out of serialisation and spreads', () => {
    expect(context.knownSecrets).toHaveLength(1);
    expect(JSON.stringify(context)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify({ ...entry(1) })).not.toContain(SECRET_VALUE);
  });
});

describe('Session', () => {
  it('tracks spend against its budget', () => {
    const session = new Session(1);
    session.record(0.4);
    expect(session.spentUsd).toBeCloseTo(0.4);
    expect(session.remainingUsd).toBeCloseTo(0.6);
    session.record(0.9);
    expect(session.remainingUsd).toBe(0);
  });

  it('runs exclusive jobs one after another, and keeps going after a failure', async () => {
    const session = new Session(1);
    const events: string[] = [];
    const job = (name: string, ms: number, fail = false) =>
      session.exclusive(async () => {
        events.push(`start ${name}`);
        await new Promise((resolve) => setTimeout(resolve, ms));
        events.push(`end ${name}`);
        if (fail) throw new Error(name);
        return name;
      });
    const results = await Promise.allSettled([job('a', 20), job('b', 5, true), job('c', 1)]);
    expect(events).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });

  it('skips a job cancelled while it waits, and runs the next one', async () => {
    const session = new Session(5);
    const events: string[] = [];
    const job = (name: string, signal?: AbortSignal) =>
      session.exclusive(async () => {
        events.push(name);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return name;
      }, signal);
    const controller = new AbortController();
    const running = job('a');
    const cancelled = job('b', controller.signal);
    const after = job('c');
    controller.abort();
    await expect(cancelled).rejects.toBeInstanceOf(RequestCancelledError);
    expect(await Promise.all([running, after])).toEqual(['a', 'c']);
    expect(events).toEqual(['a', 'c']);
  });
});

describe('ScanHistory', () => {
  const fields = (n: number) => ({
    mode: 'repository' as const,
    complete: true,
    findingIds: [finding(n).id],
    context,
  });

  it('numbers scans per session and finds them by ID or as the latest', () => {
    const history = new ScanHistory();
    expect(history.latest()).toBeUndefined();
    expect(history.add(fields(1)).scanId).toBe('scan-1');
    expect(history.add(fields(2)).scanId).toBe('scan-2');
    expect(history.get('scan-1')?.findingIds).toEqual([finding(1).id]);
    expect(history.latest()?.scanId).toBe('scan-2');
    expect(history.get('scan-3')).toBeUndefined();
  });

  it('forgets the oldest scans past its limit and never reuses an ID', () => {
    const history = new ScanHistory(2);
    for (const n of [1, 2, 3]) history.add(fields(n));
    expect(history.get('scan-1')).toBeUndefined();
    expect(history.get('scan-2')).toBeDefined();
    expect(history.latest()?.scanId).toBe('scan-3');
    expect(() => new ScanHistory(0)).toThrow(RangeError);
  });
});
