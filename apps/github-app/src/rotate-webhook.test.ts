import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { patchHookConfig, rotateWebhook, type HookConfig } from './rotate-webhook.js';

// Assembled at runtime so secret scanners stay quiet; not a real key or secret.
const PEM = [
  ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' '),
  'TUlJRXBRSUJBQUtDQVFFQXRlc3Rvbmx5bm90YXJlYWxrZXk=',
  ['-----END RSA', 'PRIVATE KEY-----'].join(' '),
].join('\\n');
const OLD_SECRET = ['old', 'secret', 'a'.repeat(40)].join('-');
const OLD_CHANNEL = 'https://smee.io/OldChannel1234';
const NEW_CHANNEL = 'https://smee.io/NewChannel5678';

function envFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'codewarden-rotate-'));
  const path = join(dir, '.env');
  writeFileSync(
    path,
    [
      '# keep me',
      'GITHUB_APP_ID=123456',
      `GITHUB_APP_PRIVATE_KEY="${PEM}"`,
      `GITHUB_WEBHOOK_SECRET=${OLD_SECRET}`,
      `CODEWARDEN_WEBHOOK_PROXY_URL=${OLD_CHANNEL}`,
      '',
    ].join('\n'),
  );
  return path;
}

describe('rotateWebhook', () => {
  it('points the App at a new channel and secret, then writes both to .env, printing neither', async () => {
    const envPath = envFile();
    const updates: { appId: string; config: HookConfig }[] = [];
    const printed: string[] = [];
    await rotateWebhook({
      envPath,
      createChannel: () => Promise.resolve(NEW_CHANNEL),
      updateHook: ({ appId }, config) => {
        updates.push({ appId, config });
        return Promise.resolve();
      },
      print: (line) => printed.push(line),
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.appId).toBe('123456');
    expect(updates[0]?.config.url).toBe(NEW_CHANNEL);
    const secret = updates[0]?.config.secret ?? '';
    expect(secret).toMatch(/^[0-9a-f]{64}$/u);

    const text = readFileSync(envPath, 'utf8');
    const env = parseEnv(text);
    expect(env.GITHUB_WEBHOOK_SECRET).toBe(secret);
    expect(env.CODEWARDEN_WEBHOOK_PROXY_URL).toBe(NEW_CHANNEL);
    expect(env.GITHUB_APP_ID).toBe('123456');
    expect(text.startsWith('# keep me\n')).toBe(true);
    expect(existsSync(`${envPath}.rotating`)).toBe(false);
    const output = printed.join('\n');
    expect(output).not.toContain(secret);
    expect(output).not.toContain(NEW_CHANNEL);
  });

  it('leaves .env untouched when GitHub refuses the update', async () => {
    const envPath = envFile();
    const before = readFileSync(envPath, 'utf8');
    await expect(
      rotateWebhook({
        envPath,
        createChannel: () => Promise.resolve(NEW_CHANNEL),
        updateHook: () => Promise.reject(new Error('403')),
        print: () => undefined,
      }),
    ).rejects.toThrow('403');
    expect(readFileSync(envPath, 'utf8')).toBe(before);
    expect(existsSync(`${envPath}.rotating`)).toBe(false);
  });

  it('refuses a channel URL that is not smee.io, before changing anything', async () => {
    const envPath = envFile();
    let updated = false;
    await expect(
      rotateWebhook({
        envPath,
        createChannel: () => Promise.resolve('https://evil.example/x'),
        updateHook: () => {
          updated = true;
          return Promise.resolve();
        },
        print: () => undefined,
      }),
    ).rejects.toThrow('smee.io returned no channel URL');
    expect(updated).toBe(false);
  });
});

describe('patchHookConfig', () => {
  it('sends the new URL and secret as the body, never as the request URL', async () => {
    const calls: { route: string; parameters: Record<string, unknown> }[] = [];
    await patchHookConfig(
      (route, parameters) => {
        calls.push({ route, parameters });
        return Promise.resolve({});
      },
      { url: NEW_CHANNEL, secret: OLD_SECRET },
    );
    expect(calls).toEqual([
      {
        route: 'PATCH /app/hook/config',
        parameters: {
          data: { url: NEW_CHANNEL, secret: OLD_SECRET, content_type: 'json', insecure_ssl: '0' },
        },
      },
    ]);
    expect(calls[0]?.parameters).not.toHaveProperty('url');
  });
});
