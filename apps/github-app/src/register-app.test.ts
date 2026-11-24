import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadGitHubAppConfig } from './config.js';
import {
  APP_EVENTS,
  APP_PERMISSIONS,
  buildAppManifest,
  manifestFormPage,
  registerApp,
  setEnvValues,
  type RegisterAppOptions,
} from './register-app.js';

// Assembled at runtime so secret scanners stay quiet; not a real key.
const PEM = [
  ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' '),
  'TUlJRXBRSUJBQUtDQVFFQXRlc3Rvbmx5bm90YXJlYWxrZXk=',
  ['-----END RSA', 'PRIVATE KEY-----'].join(' '),
].join('\n');
const GITHUB_SECRET = ['whsec', 'f'.repeat(40)].join('');
const CLIENT_SECRET = ['client', 'secret', 'e'.repeat(30)].join('-');
const CHANNEL = 'https://smee.io/AbCdEf123456';
const EXAMPLE =
  '# example\nGITHUB_APP_ID=\nGITHUB_APP_PRIVATE_KEY=\nGITHUB_WEBHOOK_SECRET=\nPORT=\n';

function conversion(webhookSecret: string | null = GITHUB_SECRET) {
  return {
    id: 123456,
    slug: 'codewarden',
    html_url: 'https://github.com/apps/codewarden',
    client_id: 'Iv1.abc',
    client_secret: CLIENT_SECRET,
    webhook_secret: webhookSecret,
    pem: PEM,
    owner: { login: 'owner' },
  };
}

interface Run {
  readonly options: RegisterAppOptions;
  readonly printed: string[];
  readonly exchanged: string[];
  /** Resolves to the local page's base URL once it is listening. */
  readonly ready: Promise<string>;
}

function setup(
  overrides: Partial<RegisterAppOptions> = {},
  reply: () => Response = () => Response.json(conversion(), { status: 201 }),
): Run {
  const dir = mkdtempSync(join(tmpdir(), 'codewarden-register-'));
  writeFileSync(join(dir, '.env.example'), EXAMPLE);
  const printed: string[] = [];
  const exchanged: string[] = [];
  let announce: (base: string) => void = () => undefined;
  const ready = new Promise<string>((resolve) => {
    announce = resolve;
  });
  const options: RegisterAppOptions = {
    envPath: join(dir, '.env'),
    examplePath: join(dir, '.env.example'),
    name: 'codewarden',
    print: (line) => printed.push(line),
    createChannel: () => Promise.resolve(CHANNEL),
    openBrowser: (url) => {
      announce(url.replace(/\/$/u, ''));
    },
    fetch: (input) => {
      exchanged.push(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      return Promise.resolve(reply());
    },
    ...overrides,
  };
  return { options, printed, exchanged, ready };
}

/** Plays the owner's browser: load the page, read the state from the form, return from GitHub. */
async function completeOnGitHub(base: string, code = 'abc123'): Promise<Response> {
  const form = await (await fetch(`${base}/`)).text();
  const state = /state=([0-9a-f]{64})/u.exec(form)?.[1] ?? '';
  return fetch(`${base}/callback?code=${code}&state=${state}`);
}

describe('buildAppManifest and manifestFormPage', () => {
  it('asks for exactly codewarden’s permissions and events, as a private App', () => {
    const manifest = buildAppManifest({
      name: 'codewarden',
      webhookUrl: CHANNEL,
      redirectUrl: 'http://127.0.0.1:1234/callback',
    });
    expect(manifest.default_permissions).toEqual({
      checks: 'write',
      contents: 'read',
      metadata: 'read',
      pull_requests: 'write',
    });
    expect(manifest).toMatchObject({
      public: false,
      hook_attributes: { url: CHANNEL, active: true },
      default_events: ['pull_request', 'pull_request_review_comment'],
      request_oauth_on_install: false,
    });
    expect(APP_PERMISSIONS).toBe(manifest.default_permissions);
    expect(APP_EVENTS).toBe(manifest.default_events);
  });

  it('escapes the manifest into the form and posts it to GitHub with the state', () => {
    const html = manifestFormPage({ name: '"><script>' }, 'f00d');
    expect(html).toContain('action="https://github.com/settings/apps/new?state=f00d"');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&#34;&#62;&#60;script&#62;');
  });
});

describe('setEnvValues', () => {
  it('replaces existing lines and appends missing ones', () => {
    expect(setEnvValues('A=\r\nB=1\n', { A: 'x', C: 'y' })).toBe('A=x\nB=1\nC=y\n');
  });
});

describe('registerApp', () => {
  it('writes the App credentials and channel to .env, prints none of them, and drops the client secret', async () => {
    const run = setup();
    const done = registerApp(run.options);
    const res = await completeOnGitHub(await run.ready);
    expect(res.status).toBe(200);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await done).toEqual({
      id: 123456,
      slug: 'codewarden',
      htmlUrl: 'https://github.com/apps/codewarden',
      webhookSecretGenerated: false,
    });
    expect(run.exchanged).toEqual(['https://api.github.com/app-manifests/abc123/conversions']);

    const envText = readFileSync(run.options.envPath, 'utf8');
    expect(envText.startsWith('# example\n')).toBe(true);
    expect(envText).not.toContain(CLIENT_SECRET);
    const config = loadGitHubAppConfig(parseEnv(envText));
    expect(config).toMatchObject({
      appId: '123456',
      privateKey: PEM,
      webhookSecret: GITHUB_SECRET,
    });
    expect(parseEnv(envText).CODEWARDEN_WEBHOOK_PROXY_URL).toBe(CHANNEL);

    const printed = run.printed.join('\n');
    for (const secret of [PEM.split('\n')[1] ?? PEM, GITHUB_SECRET, CLIENT_SECRET, CHANNEL]) {
      expect(printed).not.toContain(secret);
    }
  });

  it('makes its own webhook secret when GitHub’s is missing or short', async () => {
    const run = setup({}, () => Response.json(conversion(null), { status: 201 }));
    const done = registerApp(run.options);
    await completeOnGitHub(await run.ready);
    expect((await done).webhookSecretGenerated).toBe(true);
    const secret = parseEnv(readFileSync(run.options.envPath, 'utf8')).GITHUB_WEBHOOK_SECRET ?? '';
    expect(secret).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('ignores a callback without the right state, then completes with it', async () => {
    const run = setup();
    const done = registerApp(run.options);
    const base = await run.ready;
    expect((await fetch(`${base}/callback?code=abc&state=${'0'.repeat(64)}`)).status).toBe(400);
    expect(run.exchanged).toEqual([]);
    await completeOnGitHub(base);
    await expect(done).resolves.toMatchObject({ id: 123456 });
  });

  it('fails without writing .env when GitHub refuses the code', async () => {
    const run = setup({}, () => new Response('{}', { status: 404 }));
    const failed = expect(registerApp(run.options)).rejects.toThrow(
      'GitHub answered 404 to the code exchange',
    );
    expect((await completeOnGitHub(await run.ready)).status).toBe(502);
    await failed;
    expect(() => readFileSync(run.options.envPath, 'utf8')).toThrow();
  });

  it('refuses to overwrite App credentials already in .env', async () => {
    const run = setup();
    writeFileSync(run.options.envPath, 'GITHUB_APP_ID=42\n');
    await expect(registerApp(run.options)).rejects.toThrow(
      '.env already holds GITHUB_APP_ID; remove them first',
    );
  });

  it('reuses a smee.io channel already in .env', async () => {
    let created = 0;
    const run = setup({
      createChannel: () => {
        created += 1;
        return Promise.resolve('https://smee.io/unused-channel');
      },
    });
    writeFileSync(run.options.envPath, `${EXAMPLE}CODEWARDEN_WEBHOOK_PROXY_URL=${CHANNEL}\n`);
    const done = registerApp(run.options);
    await completeOnGitHub(await run.ready);
    await done;
    expect(created).toBe(0);
    expect(parseEnv(readFileSync(run.options.envPath, 'utf8')).CODEWARDEN_WEBHOOK_PROXY_URL).toBe(
      CHANNEL,
    );
  });

  it('times out when the owner never finishes', async () => {
    const run = setup({ timeoutMs: 50 });
    await expect(registerApp(run.options)).rejects.toThrow('timed out');
  });
});
