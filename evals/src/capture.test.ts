import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ScanReport } from '@codewarden/core';
import { buildCapture, IncompleteCaptureError, rulesDigest } from './capture.js';

function report(complete: boolean): ScanReport {
  const tools = ['semgrep', 'gitleaks', 'osv-scanner'] as const;
  return {
    findings: [],
    scanners: tools.map((tool) => ({
      tool,
      status: complete || tool !== 'semgrep' ? 'ok' : 'failed',
      version: '1.0.0',
      durationMs: 1,
      findings: 0,
      problems: [],
      error: undefined,
    })),
    complete,
    diffProblems: [],
    knownSecrets: [],
  };
}

describe('rulesDigest', () => {
  it('depends on paths and contents, not on line endings', async () => {
    const make = (content: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'codewarden-rules-'));
      mkdirSync(join(dir, 'semgrep'));
      writeFileSync(join(dir, 'semgrep', 'a.yml'), content);
      return dir;
    };
    const lf = await rulesDigest(make('rules:\n  - id: x\n'));
    expect(lf).toMatch(/^[0-9a-f]{64}$/u);
    expect(await rulesDigest(make('rules:\r\n  - id: x\r\n'))).toBe(lf);
    expect(await rulesDigest(make('rules:\n  - id: y\n'))).not.toBe(lf);
  });
});

describe('buildCapture', () => {
  const root = { kind: 'pinned-app', source: 'demo', commit: 'a'.repeat(40) } as const;

  it('builds a valid capture from a complete scan', () => {
    const capture = buildCapture({
      root,
      report: report(true),
      rulesDigest: 'b'.repeat(64),
      capturedAt: '2026-11-25',
    });
    expect(capture).toMatchObject({ id: 'demo', schemaVersion: 1, findings: [] });
    expect(capture.scanners.map((scanner) => scanner.tool)).toEqual([
      'semgrep',
      'gitleaks',
      'osv-scanner',
    ]);
  });

  it('refuses an incomplete scan', () => {
    expect(() =>
      buildCapture({
        root,
        report: report(false),
        rulesDigest: 'b'.repeat(64),
        capturedAt: '2026-11-25',
      }),
    ).toThrow(IncompleteCaptureError);
  });
});
