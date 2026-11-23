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
    });
    expect(config.temporal.taskQueue).toBe('codewarden-review');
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

  it('bounds sandbox resources so a typo cannot remove the limits', () => {
    expect(() => loadWorkerConfig({ CODEWARDEN_SCAN_TIMEOUT_SECONDS: '0' })).toThrow(ConfigError);
    expect(() => loadWorkerConfig({ CODEWARDEN_SANDBOX_MEMORY_MB: '999999' })).toThrow(ConfigError);
  });
});
