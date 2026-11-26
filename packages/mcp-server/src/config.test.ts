import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '@codewarden/core';
import { loadMcpConfig, MAX_ALLOWED_ROOTS } from './config.js';

describe('loadMcpConfig', () => {
  it('defaults to no allowed roots, the scanner names on PATH and a $5 session budget', () => {
    expect(loadMcpConfig({})).toEqual({
      allowedRoots: [],
      binaries: { semgrep: 'semgrep', gitleaks: 'gitleaks', 'osv-scanner': 'osv-scanner' },
      timeoutSeconds: 300,
      sessionBudgetUsd: 5,
    });
  });

  it('splits the allowed roots on the platform delimiter, trimming and dropping empty entries', () => {
    expect(
      loadMcpConfig({ CODEWARDEN_MCP_ALLOWED_ROOTS: ' /work/a :/work/b::' }, path.posix)
        .allowedRoots,
    ).toEqual(['/work/a', '/work/b']);
    expect(
      loadMcpConfig({ CODEWARDEN_MCP_ALLOWED_ROOTS: 'C:\\code;D:\\repos\\app;' }, path.win32)
        .allowedRoots,
    ).toEqual(['C:\\code', 'D:\\repos\\app']);
  });

  it('refuses relative roots, naming the variable but not the value', () => {
    const load = () =>
      loadMcpConfig({ CODEWARDEN_MCP_ALLOWED_ROOTS: '/work/a:relative-secret-dir' }, path.posix);
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/CODEWARDEN_MCP_ALLOWED_ROOTS: every entry must be an absolute path/);
    expect(load).not.toThrow(/relative-secret-dir/);
  });

  it('refuses too many roots', () => {
    const roots = Array.from({ length: MAX_ALLOWED_ROOTS + 1 }, (_, i) => `/r${i}`).join(':');
    expect(() => loadMcpConfig({ CODEWARDEN_MCP_ALLOWED_ROOTS: roots }, path.posix)).toThrow(
      ConfigError,
    );
  });

  it('reads the scanner binaries, timeout and session budget', () => {
    const config = loadMcpConfig({
      CODEWARDEN_SEMGREP_BIN: '/opt/semgrep',
      CODEWARDEN_GITLEAKS_BIN: '/opt/gitleaks',
      CODEWARDEN_OSV_SCANNER_BIN: '/opt/osv-scanner',
      CODEWARDEN_SCAN_TIMEOUT_SECONDS: '60',
      CODEWARDEN_MCP_SESSION_BUDGET_USD: '0',
    });
    expect(config).toMatchObject({
      binaries: {
        semgrep: '/opt/semgrep',
        gitleaks: '/opt/gitleaks',
        'osv-scanner': '/opt/osv-scanner',
      },
      timeoutSeconds: 60,
      sessionBudgetUsd: 0,
    });
    expect(() => loadMcpConfig({ CODEWARDEN_MCP_SESSION_BUDGET_USD: '-1' })).toThrow(ConfigError);
  });
});
