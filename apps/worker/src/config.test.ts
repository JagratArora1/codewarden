import { describe, expect, it } from 'vitest';
import { ConfigError } from '@codewarden/core';
import { loadWorkerConfig } from './config.js';

describe('loadWorkerConfig', () => {
  it('defaults to the Docker sandbox with conservative limits', () => {
    const config = loadWorkerConfig({});
    expect(config.sandbox).toEqual({
      mode: 'docker',
      image: 'codewarden-scanners:local',
      timeoutSeconds: 300,
      memoryMb: 1024,
      cpus: 1,
      osvDatabaseDir: undefined,
    });
    expect(config.binaries.semgrep).toBe('semgrep');
    expect(config.temporal.taskQueue).toBe('codewarden-review');
    expect(config.checkout).toMatchObject({
      maxFiles: 50_000,
      maxBytes: 500 * 1024 * 1024,
      timeoutSeconds: 300,
    });
    expect(config.checkout.workspaceRoot).toMatch(/codewarden-reviews$/u);
  });

  it('runs two activities at once by default, bounded from 1 to 32', () => {
    expect(loadWorkerConfig({}).temporal.maxConcurrentActivities).toBe(2);
    expect(
      loadWorkerConfig({ CODEWARDEN_WORKER_MAX_ACTIVITIES: '4' }).temporal.maxConcurrentActivities,
    ).toBe(4);
    expect(() => loadWorkerConfig({ CODEWARDEN_WORKER_MAX_ACTIVITIES: '0' })).toThrow();
    expect(() => loadWorkerConfig({ CODEWARDEN_WORKER_MAX_ACTIVITIES: '100' })).toThrow();
  });

  it('bounds the checkout limits', () => {
    expect(() => loadWorkerConfig({ CODEWARDEN_CHECKOUT_MAX_FILES: '0' })).toThrow(ConfigError);
    expect(() => loadWorkerConfig({ CODEWARDEN_CHECKOUT_MAX_MB: '-1' })).toThrow(ConfigError);
    const custom = loadWorkerConfig({ CODEWARDEN_WORKSPACE_DIR: '/srv/reviews' });
    expect(custom.checkout.workspaceRoot).toBe('/srv/reviews');
  });

  it('allows the local-exec fallback for development without Docker', () => {
    const config = loadWorkerConfig({ NODE_ENV: 'development', CODEWARDEN_SANDBOX: 'local' });
    expect(config.sandbox.mode).toBe('local');
  });

  it('refuses unsandboxed scanning in production', () => {
    expect(() => loadWorkerConfig({ NODE_ENV: 'production', CODEWARDEN_SANDBOX: 'local' })).toThrow(
      ConfigError,
    );
    expect(loadWorkerConfig({ NODE_ENV: 'production' }).sandbox.mode).toBe('docker');
  });

  it('reads the review backend, so hosted mode leaves the reaction poll to Actions (D83)', () => {
    expect(loadWorkerConfig({}).reviewBackend).toBe('temporal');
    expect(loadWorkerConfig({ CODEWARDEN_REVIEW_BACKEND: 'actions' }).reviewBackend).toBe(
      'actions',
    );
    expect(() => loadWorkerConfig({ CODEWARDEN_REVIEW_BACKEND: 'cron' })).toThrow(ConfigError);
  });

  it('bounds sandbox resources so a typo cannot remove the limits', () => {
    expect(() => loadWorkerConfig({ CODEWARDEN_SCAN_TIMEOUT_SECONDS: '0' })).toThrow(ConfigError);
    expect(() => loadWorkerConfig({ CODEWARDEN_SANDBOX_MEMORY_MB: '999999' })).toThrow(ConfigError);
  });
});
