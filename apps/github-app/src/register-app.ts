import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseEnv } from 'node:util';
import { z } from 'zod';

/**
 * One-click GitHub App registration through GitHub's App manifest flow ("Registering a GitHub App
 * from a manifest", checked 2026-11-24): a local page posts a manifest with codewarden's settings
 * to github.com; after the owner clicks "Create GitHub App", GitHub redirects back here with a
 * one-hour code, which `POST /app-manifests/{code}/conversions` exchanges for the App ID, private
 * key and a webhook secret GitHub generated. They go straight into `.env` and are never printed.
 */

/** Exactly the permissions codewarden may hold (CLAUDE.md "Security rules", ARCHITECTURE §8.2). */
export const APP_PERMISSIONS = {
  checks: 'write',
  contents: 'read',
  metadata: 'read',
  pull_requests: 'write',
} as const;
export const APP_EVENTS = ['pull_request', 'pull_request_review_comment'] as const;

const APP_CREDENTIAL_VARS = ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET'];
const PROXY_VAR = 'CODEWARDEN_WEBHOOK_PROXY_URL';
const SMEE_CHANNEL = /^https:\/\/smee\.io\/[A-Za-z0-9_-]{8,64}$/u;
/** GitHub App names: at most 34 characters. */
export const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,33}$/u;
const MIN_WEBHOOK_SECRET_LENGTH = 32;

export class RegistrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistrationError';
  }
}

export interface ManifestSettings {
  readonly name: string;
  readonly webhookUrl: string;
  readonly redirectUrl: string;
}

export function buildAppManifest(settings: ManifestSettings) {
  return {
    name: settings.name,
    url: 'https://codewarden-theta.vercel.app',
    description:
      'AI security reviewer for pull requests: Semgrep, OSV-Scanner and gitleaks findings, triaged by Claude.',
    hook_attributes: { url: settings.webhookUrl, active: true },
    redirect_url: settings.redirectUrl,
    public: false,
    default_permissions: APP_PERMISSIONS,
    default_events: APP_EVENTS,
    request_oauth_on_install: false,
    setup_on_update: false,
  };
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/gu, (char) => `&#${String(char.charCodeAt(0))};`);

/** The local page whose form posts the manifest to GitHub (no script: the owner clicks). */
export function manifestFormPage(manifest: object, state: string): string {
  const action = `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`;
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Register codewarden</title></head><body>',
    '<h1>Register the codewarden GitHub App</h1>',
    '<p>GitHub shows the App settings, already filled in. Check them, then click <b>Create GitHub App</b>.</p>',
    `<form action="${escapeHtml(action)}" method="post">`,
    `<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">`,
    '<button type="submit">Continue to GitHub</button></form></body></html>',
  ].join('\n');
}

/** The conversion response, reduced to what codewarden keeps (the client secret is dropped). */
export const AppConversionSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().regex(/^[a-z0-9-]{1,64}$/u),
  html_url: z.string().regex(/^https:\/\/github\.com\/apps\/[a-z0-9-]{1,64}$/u),
  pem: z
    .string()
    .transform((value) => value.replace(/\r/gu, '').trim())
    .refine((value) =>
      /^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[\s\S]+\n-----END [A-Z ]*PRIVATE KEY-----$/u.test(
        value,
      ),
    ),
  webhook_secret: z.string().nullable(),
});
export type AppConversion = z.infer<typeof AppConversionSchema>;

/** Sets `KEY=value` lines, replacing an existing line for the key or appending one. */
export function setEnvValues(text: string, values: Readonly<Record<string, string>>): string {
  const lines = text.replace(/\r/gu, '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const [key, value] of Object.entries(values)) {
    const index = lines.findIndex((line) => line.startsWith(`${key}=`));
    if (index === -1) lines.push(`${key}=${value}`);
    else lines[index] = `${key}=${value}`;
  }
  return `${lines.join('\n')}\n`;
}

/** A PEM as one double-quoted line with `\n` escapes, which `--env-file` and the config both read. */
const pemForEnv = (pem: string): string => `"${pem.split('\n').join('\\n')}"`;

export interface RegisterAppOptions {
  readonly envPath: string;
  /** Copied to `envPath` first when that file doesn't exist yet. */
  readonly examplePath: string;
  readonly name: string;
  readonly print: (line: string) => void;
  /** Creates a smee.io channel (default in `setup-app.ts`: `SmeeClient.createChannel`). */
  readonly createChannel: () => Promise<string>;
  readonly openBrowser?: (url: string) => void;
  readonly fetch?: typeof fetch;
  /** How long to wait for the owner to finish on GitHub. Default 15 minutes. */
  readonly timeoutMs?: number;
}

export interface RegisteredApp {
  readonly id: number;
  readonly slug: string;
  readonly htmlUrl: string;
  readonly webhookSecretGenerated: boolean;
}

async function readEnvText(options: RegisterAppOptions): Promise<string> {
  try {
    return await readFile(options.envPath, 'utf8');
  } catch {
    return readFile(options.examplePath, 'utf8');
  }
}

function sendPage(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; form-action https://github.com",
  });
  res.end(body);
}

const page = (title: string, text: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body></html>`;

const sameString = (a: string, b: string): boolean =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Registers the App and writes its credentials to `.env`. Refuses when `.env` already holds App
 * credentials, so an existing registration is never overwritten.
 */
export async function registerApp(options: RegisterAppOptions): Promise<RegisteredApp> {
  if (!APP_NAME.test(options.name)) throw new RegistrationError('the App name is not valid');
  const envText = await readEnvText(options);
  const existing = parseEnv(envText);
  const present = APP_CREDENTIAL_VARS.filter((key) => (existing[key] ?? '') !== '');
  if (present.length > 0) {
    throw new RegistrationError(
      `.env already holds ${present.join(', ')}; remove them first to register a new App`,
    );
  }
  const savedChannel = existing[PROXY_VAR] ?? '';
  const channel = SMEE_CHANNEL.test(savedChannel) ? savedChannel : await options.createChannel();
  if (!SMEE_CHANNEL.test(channel)) throw new RegistrationError('smee.io returned no channel URL');

  const doFetch = options.fetch ?? fetch;
  const state = randomBytes(32).toString('hex');
  let finished = false;

  return new Promise<RegisteredApp>((resolvePromise, rejectPromise) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void handle(req, res);
    });
    const timer = setTimeout(
      () => {
        finish(new RegistrationError('timed out waiting for the registration on GitHub'));
      },
      options.timeoutMs ?? 15 * 60 * 1000,
    );

    function finish(outcome: RegisteredApp | Error): void {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      server.close();
      if (outcome instanceof Error) rejectPromise(outcome);
      else resolvePromise(outcome);
    }

    let manifestPage = '';
    async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'GET') {
        sendPage(res, 405, page('Not allowed', ''));
        return;
      }
      if (url.pathname === '/') {
        sendPage(res, 200, manifestPage);
        return;
      }
      if (url.pathname !== '/callback') {
        sendPage(res, 404, page('Not found', ''));
        return;
      }
      if (finished) {
        sendPage(res, 409, page('Already done', 'Return to the terminal.'));
        return;
      }

      const code = url.searchParams.get('code') ?? '';
      if (
        !sameString(url.searchParams.get('state') ?? '', state) ||
        !/^[A-Za-z0-9_.-]{1,256}$/u.test(code)
      ) {
        sendPage(res, 400, page('Invalid request', 'This link did not come from GitHub.'));
        return;
      }
      try {
        const response = await doFetch(
          `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
          {
            method: 'POST',
            headers: { accept: 'application/vnd.github+json', 'user-agent': 'codewarden-setup' },
          },
        );
        if (response.status !== 201) {
          throw new RegistrationError(
            `GitHub answered ${String(response.status)} to the code exchange`,
          );
        }
        const parsed = AppConversionSchema.safeParse(await response.json());
        if (!parsed.success) throw new RegistrationError('GitHub returned an unexpected App');
        const app = parsed.data;
        const githubSecret = app.webhook_secret ?? '';
        const webhookSecretGenerated = githubSecret.length < MIN_WEBHOOK_SECRET_LENGTH;
        const webhookSecret = webhookSecretGenerated
          ? randomBytes(32).toString('hex')
          : githubSecret;
        await writeFile(
          options.envPath,
          setEnvValues(envText, {
            GITHUB_APP_ID: String(app.id),
            GITHUB_APP_PRIVATE_KEY: pemForEnv(app.pem),
            GITHUB_WEBHOOK_SECRET: webhookSecret,
            [PROXY_VAR]: channel,
          }),
          'utf8',
        );
        sendPage(
          res,
          200,
          page(
            'codewarden is registered',
            `GitHub App ${app.slug} is ready. Return to the terminal.`,
          ),
        );
        finish({ id: app.id, slug: app.slug, htmlUrl: app.html_url, webhookSecretGenerated });
      } catch (error) {
        sendPage(res, 502, page('Registration failed', 'See the terminal.'));
        finish(
          error instanceof RegistrationError
            ? error
            : new RegistrationError('the code exchange failed'),
        );
      }
    }

    server.on('error', () => {
      finish(new RegistrationError('could not start the local registration page'));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${String(port)}`;
      const manifest = buildAppManifest({
        name: options.name,
        webhookUrl: channel,
        redirectUrl: `${base}/callback`,
      });
      manifestPage = manifestFormPage(manifest, state);
      options.print(`Open ${base}/ in your browser (signed in to GitHub) and follow the steps.`);
      options.openBrowser?.(`${base}/`);
    });
  });
}
