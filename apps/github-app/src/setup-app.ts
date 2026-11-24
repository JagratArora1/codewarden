import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { SmeeClient } from 'smee-client';
import { APP_NAME, registerApp, RegistrationError } from './register-app.js';

/**
 * `npm run setup:app [-- --name <App name>]`: register the GitHub App in one click (task 4.1,
 * docs/GITHUB_APP.md "Quick path"). Run from the repo root; writes `.env` there. Prints no secret.
 */
const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

function openBrowser(url: string): void {
  const opener =
    process.platform === 'win32'
      ? 'explorer.exe'
      : process.platform === 'darwin'
        ? 'open'
        : 'xdg-open';
  // Detached with no pipes and unreferenced: on Windows the browser explorer.exe starts can
  // inherit stdio pipes and keep this process alive after registration. The URL is printed
  // anyway, so a failure to open the browser is ignored.
  const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
  child.on('error', () => undefined);
  child.unref();
}

const args = process.argv.slice(2);
const nameIndex = args.indexOf('--name');
// `codewarden` itself is reserved on GitHub (an account has that name).
const name = nameIndex === -1 ? 'codewarden-review' : (args[nameIndex + 1] ?? '');
if (!APP_NAME.test(name)) {
  print('codewarden setup:app: --name must be 1 to 34 letters, digits, spaces, - or _.');
  process.exit(2);
}

try {
  const app = await registerApp({
    envPath: resolve('.env'),
    examplePath: resolve('.env.example'),
    name,
    print,
    createChannel: () => SmeeClient.createChannel(),
    openBrowser,
  });
  print(`Registered the GitHub App ${app.slug} (App ID ${String(app.id)}): ${app.htmlUrl}`);
  print(
    '.env now holds GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET and CODEWARDEN_WEBHOOK_PROXY_URL (values not printed).',
  );
  print(
    'Copy them from .env into your password manager. GitHub also made a client secret; codewarden discards it.',
  );
  if (app.webhookSecretGenerated) {
    print(
      "GitHub's webhook secret was missing or too short, so .env holds a new one: paste GITHUB_WEBHOOK_SECRET from .env into the App settings (Webhook secret) and save.",
    );
  }
} catch (error) {
  print(
    `codewarden setup:app: ${error instanceof RegistrationError ? error.message : 'unexpected failure'}`,
  );
  process.exitCode = 1;
}
