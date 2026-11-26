import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  parseEnv,
  SANDBOX_SCAN_ROOT,
  ScannerConfigError,
  scannerEnvFields,
  scannerSettingsFromEnv,
  type Env,
} from '@codewarden/core';
import { z } from 'zod';
import { loadMcpConfig, MAX_ALLOWED_ROOTS } from './config.js';
import { defaultScannerFor } from './stdio.js';

/** The worker's sandbox settings, parsed the worker's way (same core fields, default docker). */
const loadWorkerSandbox = (env: Env) =>
  scannerSettingsFromEnv(parseEnv(z.object(scannerEnvFields('docker')), env)).sandbox;

describe('loadMcpConfig', () => {
  it('defaults to no allowed roots, local scanners on PATH and a $5 session budget', () => {
    expect(loadMcpConfig({})).toEqual({
      allowedRoots: [],
      sandbox: {
        mode: 'local',
        image: 'codewarden-scanners:local',
        timeoutSeconds: 300,
        memoryMb: 1024,
        cpus: 1,
        osvDatabaseDir: undefined,
      },
      binaries: { semgrep: 'semgrep', gitleaks: 'gitleaks', 'osv-scanner': 'osv-scanner' },
      sessionBudgetUsd: 5,
    });
  });

  it('reads the Docker sandbox settings with the same variables as the worker', () => {
    const env = {
      CODEWARDEN_SANDBOX: 'docker',
      CODEWARDEN_SANDBOX_IMAGE: 'codewarden-scanners:test',
      CODEWARDEN_OSV_DB_DIR: '/var/lib/codewarden/osv-db',
      CODEWARDEN_SANDBOX_MEMORY_MB: '2048',
      CODEWARDEN_SANDBOX_CPUS: '2',
      CODEWARDEN_SCAN_TIMEOUT_SECONDS: '900',
    };
    const config = loadMcpConfig(env);
    expect(config.sandbox).toEqual({
      mode: 'docker',
      image: 'codewarden-scanners:test',
      timeoutSeconds: 900,
      memoryMb: 2048,
      cpus: 2,
      osvDatabaseDir: '/var/lib/codewarden/osv-db',
    });
    // One parser for both: the worker reads the same values from the same variables.
    expect(loadWorkerSandbox(env)).toEqual(config.sandbox);
    for (const bad of [
      { CODEWARDEN_SANDBOX: 'vm' },
      { CODEWARDEN_SANDBOX_MEMORY_MB: '64' },
      { CODEWARDEN_SANDBOX_CPUS: '0' },
    ]) {
      expect(() => loadMcpConfig(bad), JSON.stringify(bad)).toThrow(ConfigError);
    }
  });

  it('gives each scanned directory its runner: itself locally, /src in the sandbox', () => {
    const dir = path.resolve('repo-under-test');
    const local = defaultScannerFor(loadMcpConfig({}))(dir);
    expect(local.root).toBe(dir);
    const sandboxed = defaultScannerFor(
      loadMcpConfig({ CODEWARDEN_SANDBOX: 'docker', CODEWARDEN_OSV_DB_DIR: path.resolve('osv') }),
    )(dir);
    expect(sandboxed.root).toBe(SANDBOX_SCAN_ROOT);
    // The sandbox refuses a path it can't mount safely, at once and with a value-free message.
    expect(() =>
      defaultScannerFor(loadMcpConfig({ CODEWARDEN_SANDBOX: 'docker' }))(`${dir},readonly=false`),
    ).toThrow(ScannerConfigError);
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
      sandbox: { timeoutSeconds: 60 },
      sessionBudgetUsd: 0,
    });
    expect(() => loadMcpConfig({ CODEWARDEN_MCP_SESSION_BUDGET_USD: '-1' })).toThrow(ConfigError);
  });
});
