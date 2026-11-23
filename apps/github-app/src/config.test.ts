import { describe, expect, it } from 'vitest';
import { ConfigError } from '@codewarden/core';
import { loadGitHubAppConfig } from './config.js';
import { shouldReview } from './events.js';

// Test-only key material: a PEM envelope around junk, not a real key. The armour lines are
// assembled at runtime so secret scanners (including codewarden's own gitleaks run) stay quiet.
const armour = (edge: 'BEGIN' | 'END') => `-----${edge} RSA PRIVATE KEY-----`;
const FAKE_PEM_ESCAPED = `${armour('BEGIN')}\\nTUlJRWZha2VrZXlmb3J0ZXN0cw==\\n${armour('END')}`;
const WEBHOOK_SECRET = 'test-webhook-secret-0123456789abcdef';

const validEnv = {
  GITHUB_APP_ID: '123456',
  GITHUB_APP_PRIVATE_KEY: FAKE_PEM_ESCAPED,
  GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
};

describe('loadGitHubAppConfig', () => {
  it('parses a minimal environment and applies defaults', () => {
    const config = loadGitHubAppConfig(validEnv);
    expect(config.appId).toBe('123456');
    expect(config.port).toBe(3000);
    expect(config.temporal).toEqual({
      address: 'localhost:7233',
      namespace: 'default',
      taskQueue: 'codewarden-review',
    });
  });

  it('turns literal \\n escapes from a one-line .env value into real newlines', () => {
    const { privateKey } = loadGitHubAppConfig(validEnv);
    expect(privateKey.split('\n')).toHaveLength(3);
    expect(privateKey.startsWith(`${armour('BEGIN')}\n`)).toBe(true);
  });

  it('refuses to start without a strong webhook secret', () => {
    expect(() => loadGitHubAppConfig({ ...validEnv, GITHUB_WEBHOOK_SECRET: undefined })).toThrow(
      ConfigError,
    );
    expect(() => loadGitHubAppConfig({ ...validEnv, GITHUB_WEBHOOK_SECRET: 'short' })).toThrow(
      ConfigError,
    );
  });

  it('never echoes secret values in validation errors', () => {
    const leakyEnv = { ...validEnv, GITHUB_APP_PRIVATE_KEY: 'not-a-pem-but-still-secret-value' };
    try {
      loadGitHubAppConfig(leakyEnv);
      expect.unreachable('expected a ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect(String(error)).toContain('GITHUB_APP_PRIVATE_KEY');
      expect(String(error)).not.toContain('not-a-pem-but-still-secret-value');
    }
  });
});

describe('shouldReview', () => {
  it('reviews ready PRs on open, push, reopen and ready_for_review', () => {
    for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review']) {
      expect(shouldReview({ action, draft: false, fromFork: false })).toBe(true);
    }
  });

  it('skips drafts and unrelated actions', () => {
    expect(shouldReview({ action: 'opened', draft: true, fromFork: false })).toBe(false);
    expect(shouldReview({ action: 'labeled', draft: false, fromFork: false })).toBe(false);
    expect(shouldReview({ action: 'closed', draft: false, fromFork: false })).toBe(false);
  });
});
