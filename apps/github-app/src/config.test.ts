import { parseEnv as parseDotenv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '@codewarden/core';
import {
  GITHUB_APP_CREDENTIAL_VARS,
  loadGitHubAppConfig,
  loadGitHubAppCredentials,
  loadReceiverConfig,
} from './config.js';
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

  it('reads a multi-line double-quoted key from a .env file, even with CRLF line endings', () => {
    // node:util parseEnv is the parser behind `node --env-file` (and `tsx --env-file`).
    const dotenv = [
      'GITHUB_APP_ID=123456',
      `GITHUB_APP_PRIVATE_KEY="${armour('BEGIN')}`,
      'TUlJRWZha2VrZXlmb3J0ZXN0cw==',
      `${armour('END')}"`,
      `GITHUB_WEBHOOK_SECRET=${WEBHOOK_SECRET}`,
      '',
    ].join('\r\n');
    const { privateKey } = loadGitHubAppConfig(parseDotenv(dotenv));
    expect(privateKey.split('\n')).toHaveLength(3);
    expect(privateKey).not.toContain('\r');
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

describe('loadReceiverConfig', () => {
  it('switches webhooks off when no App credential is set', () => {
    expect(loadReceiverConfig({})).toEqual({ webhooks: 'not-configured' });
    // Empty values (`FOO=` in a .env file) count as unset.
    const blank = Object.fromEntries(GITHUB_APP_CREDENTIAL_VARS.map((name) => [name, '']));
    expect(loadReceiverConfig(blank)).toEqual({ webhooks: 'not-configured' });
  });

  it('ignores unrelated variables, including NODE_ENV=production', () => {
    const env = { NODE_ENV: 'production', PORT: '8080', TEMPORAL_ADDRESS: 'temporal:7233' };
    expect(loadReceiverConfig(env)).toEqual({ webhooks: 'not-configured' });
  });

  it('serves webhooks when every credential is set and valid', () => {
    expect(loadReceiverConfig(validEnv)).toMatchObject({
      webhooks: 'configured',
      app: { appId: '123456', webhookSecret: WEBHOOK_SECRET },
    });
  });

  it('refuses a partial setup instead of serving webhooks half-configured', () => {
    for (const name of GITHUB_APP_CREDENTIAL_VARS) {
      expect(() => loadReceiverConfig({ ...validEnv, [name]: undefined })).toThrow(ConfigError);
    }
    try {
      loadReceiverConfig({ GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET });
      expect.unreachable('expected a ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect(String(error)).toContain('GITHUB_APP_ID');
      expect(String(error)).toContain('GITHUB_APP_PRIVATE_KEY');
      expect(String(error)).not.toContain(WEBHOOK_SECRET);
    }
  });

  it('still rejects a weak webhook secret', () => {
    expect(() => loadReceiverConfig({ ...validEnv, GITHUB_WEBHOOK_SECRET: 'short' })).toThrow(
      ConfigError,
    );
  });
});

describe('the review backend switch (D80)', () => {
  // A token-shaped test value, assembled at runtime so secret scanners stay quiet.
  const TOKEN = ['github', 'pat', '11TESTONLY0000000000000000000000000000'].join('_');

  it('defaults to Temporal, so the trial on the PC is unchanged', () => {
    expect(loadGitHubAppConfig(validEnv).reviewBackend).toEqual({ kind: 'temporal' });
    expect(
      loadGitHubAppConfig({ ...validEnv, CODEWARDEN_REVIEW_BACKEND: 'temporal' }).reviewBackend,
    ).toEqual({ kind: 'temporal' });
  });

  it('dispatches through Actions with a token and the repository', () => {
    const config = loadGitHubAppConfig({
      ...validEnv,
      CODEWARDEN_REVIEW_BACKEND: 'actions',
      CODEWARDEN_DISPATCH_TOKEN: TOKEN,
      CODEWARDEN_DISPATCH_REPO: 'JagratArora1/codewarden',
    });
    expect(config.reviewBackend).toEqual({
      kind: 'actions',
      token: TOKEN,
      repository: 'JagratArora1/codewarden',
    });
  });

  it('fails closed when the Actions backend lacks its token or repository, naming only variables', () => {
    for (const missing of ['CODEWARDEN_DISPATCH_TOKEN', 'CODEWARDEN_DISPATCH_REPO']) {
      const env: Record<string, string | undefined> = {
        ...validEnv,
        CODEWARDEN_REVIEW_BACKEND: 'actions',
        CODEWARDEN_DISPATCH_TOKEN: TOKEN,
        CODEWARDEN_DISPATCH_REPO: 'owner/codewarden',
        [missing]: '',
      };
      try {
        loadReceiverConfig(env);
        expect.unreachable('expected a ConfigError');
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect(String(error)).toContain(missing);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
  });

  it('rejects an unknown backend, a malformed repository and a malformed token without echoing it', () => {
    expect(() => loadGitHubAppConfig({ ...validEnv, CODEWARDEN_REVIEW_BACKEND: 'queue' })).toThrow(
      ConfigError,
    );
    const base = { ...validEnv, CODEWARDEN_REVIEW_BACKEND: 'actions' };
    expect(() =>
      loadGitHubAppConfig({
        ...base,
        CODEWARDEN_DISPATCH_TOKEN: TOKEN,
        CODEWARDEN_DISPATCH_REPO: 'https://github.com/owner/codewarden',
      }),
    ).toThrow(ConfigError);
    const badToken = `${TOKEN} with spaces`;
    try {
      loadGitHubAppConfig({
        ...base,
        CODEWARDEN_DISPATCH_TOKEN: badToken,
        CODEWARDEN_DISPATCH_REPO: 'owner/codewarden',
      });
      expect.unreachable('expected a ConfigError');
    } catch (error) {
      expect(String(error)).toContain('CODEWARDEN_DISPATCH_TOKEN');
      expect(String(error)).not.toContain(TOKEN);
    }
  });
});

describe('loadGitHubAppCredentials', () => {
  it('needs only the App ID and key, and accepts a key with real newlines (an Actions secret)', () => {
    const multiLine = [armour('BEGIN'), 'TUlJRWZha2VrZXlmb3J0ZXN0cw==', armour('END'), ''].join(
      '\n',
    );
    const credentials = loadGitHubAppCredentials({
      GITHUB_APP_ID: '123456',
      GITHUB_APP_PRIVATE_KEY: multiLine,
    });
    expect(credentials.appId).toBe('123456');
    expect(credentials.privateKey.split('\n')).toHaveLength(3);
    expect(loadGitHubAppCredentials(validEnv).privateKey.split('\n')).toHaveLength(3);
    expect(() => loadGitHubAppCredentials({ GITHUB_APP_ID: '123456' })).toThrow(ConfigError);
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
