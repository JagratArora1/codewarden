# Registering the codewarden GitHub App

PLAN.md task 4.1. Jagrat follows this once, by hand, in a browser. It takes about 15 minutes.
Nothing here is automated, and no step needs the code from M4 to be finished.

Checked on 2026-11-24 against GitHub's docs ("Registering a GitHub App", "Managing private keys
for GitHub Apps", "Webhook events and payloads", "Validating webhook deliveries"). Anything the
docs didn't confirm is marked **verify when registering**: check it in the form and fix this
guide if it differs.

## What you end up with

| Value                | Where GitHub shows it                                     | Secret? | Goes into                                     |
| -------------------- | --------------------------------------------------------- | ------- | --------------------------------------------- |
| App ID (a number)    | App settings → General → "About" → "App ID"               | No      | `GITHUB_APP_ID`                               |
| Private key (`.pem`) | App settings → General → "Private keys" (downloaded once) | Yes     | `GITHUB_APP_PRIVATE_KEY`                      |
| Webhook secret       | Never shown again; you generate it                        | Yes     | `GITHUB_WEBHOOK_SECRET`                       |
| App slug             | The App's public page URL (`github.com/apps/<slug>`)      | No      | Nothing yet; comments appear as `<slug>[bot]` |

The settings page also shows a "Client ID" and offers "Client secrets". codewarden signs its
App tokens with the App ID and never signs users in (OAuth), so it needs neither. Don't generate
a client secret.

## Before you start

1. Have a password manager entry ready, named for example "codewarden GitHub App". Every value
   above goes there first.
2. Generate the webhook secret (64 hex characters, 256 bits of randomness). Either command works
   in Git Bash:

   ```bash
   openssl rand -hex 32
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

   Paste the output into the password manager entry. Don't put it in a file in the repo, a
   chat or a shell history you share. codewarden rejects secrets under 32 characters.

## Step 1: open the form

GitHub → your profile picture → **Settings** → **Developer settings** (bottom of the left
sidebar) → **GitHub Apps** → **New GitHub App**. Register it on Jagrat's personal account, since
the repos it will review (meetai, ai-saas-platform) live there. (For an organization the path is
**Your organizations** → **Settings** next to the organization, then the same.)

## Step 2: fill in the form

Fields in the order the form shows them:

| Field                                                      | Value                                                                                                                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub App name**                                        | `codewarden`. Names are unique across GitHub, at most 34 characters, and can't be another account's name. If it's taken, use something like `codewarden-review` and note the slug. |
| **Description**                                            | `AI security reviewer for pull requests: Semgrep, OSV-Scanner and gitleaks findings triaged by Claude.`                                                                            |
| **Homepage URL**                                           | `https://codewarden-theta.vercel.app`                                                                                                                                              |
| **Callback URL**                                           | Leave empty (no user sign-in).                                                                                                                                                     |
| **Expire user authorization tokens**                       | Leave as it is (selected). It only affects user tokens, which codewarden never requests.                                                                                           |
| **Request user authorization (OAuth) during installation** | Leave unselected.                                                                                                                                                                  |
| **Enable Device Flow**                                     | Leave unselected.                                                                                                                                                                  |
| **Setup URL**                                              | Leave empty.                                                                                                                                                                       |
| **Redirect on update**                                     | Leave unselected.                                                                                                                                                                  |
| Webhook **Active**                                         | Selected.                                                                                                                                                                          |
| **Webhook URL**                                            | `https://codewarden-theta.vercel.app/webhooks`                                                                                                                                     |
| **Webhook secret**                                         | The secret you generated above. GitHub sends no `X-Hub-Signature-256` header without one, and codewarden rejects every unsigned delivery.                                          |
| **SSL verification**                                       | **Enable SSL verification** (the default).                                                                                                                                         |

### Permissions

Under **Repository permissions** set exactly these, and leave everything else at **No access**.
Leave **Organization permissions** and **Account permissions** all at **No access**.

| Repository permission | Access         | Why                                                                                        |
| --------------------- | -------------- | ------------------------------------------------------------------------------------------ |
| **Checks**            | Read and write | Create and update the codewarden check run.                                                |
| **Contents**          | Read-only      | Fetch the PR's base and head commits over HTTPS; compare commits.                          |
| **Metadata**          | Read-only      | GitHub requires it once any repository permission is chosen (the form marks it mandatory). |
| **Pull requests**     | Read and write | Read the PR and its changed files; post the review with inline comments.                   |

The Metadata line is not in GitHub's current registration docs; older GitHub docs say apps have
read-only metadata by default and that it can't be set to No access while any repository
permission is selected. **Verify when registering** that the form shows it as mandatory.

These are the only permissions codewarden may hold (CLAUDE.md "Security rules", ARCHITECTURE
§8.2). Adding one needs a DECISIONS entry, and every installation has to approve the change.

### Subscribe to events

The checkboxes offered depend on the permissions above, so set permissions first. Select:

- **Pull request**: starts a review on `opened`, `synchronize`, `reopened` and
  `ready_for_review` (drafts are skipped).
- **Pull request review comment**: for `/codewarden fp|tp` replies (M7, deferred past v0.1;
  the receiver acknowledges and ignores these until then).

Leave every other event unselected. Not in the list, and needing nothing from you:

- `installation` and `installation_repositories` are delivered to every GitHub App
  automatically; GitHub's docs say "You cannot manually subscribe to this event." codewarden
  uses them to keep its `installations` and `repositories` tables current.
- `check_run` and `check_suite`: GitHub's docs say apps with write access to Checks are
  subscribed automatically. The receiver acknowledges and ignores them.

### Where can this GitHub App be installed?

**Only on this account.** The App is private to Jagrat's account until v0.1 is public.

Click **Create GitHub App**.

## Step 3: note the App ID

The App's settings page opens (later: **Settings** → **Developer settings** → **GitHub Apps** →
**Edit** next to the App). Copy the **App ID** from the "About" section into the password
manager entry. Also note the App's public URL (`https://github.com/apps/<slug>`).

## Step 4: generate the private key

On the same settings page, scroll to **Private keys** and click **Generate a private key**
(GitHub's docs describe the path as **Credentials** → **Key pairs** → **New key**; **verify
when registering** which labels the page shows). A `.pem` file downloads. GitHub keeps only the
public half, so this file is the only copy.

1. Check that the file matches the key GitHub lists, by comparing the SHA-256 fingerprint GitHub
   shows next to the key with:

   ```bash
   openssl rsa -in ~/Downloads/<file>.pem -pubout -outform DER | openssl sha256 -binary | openssl base64
   ```

2. Save the whole file in the password manager entry (as an attachment, or the full text
   including the `-----BEGIN` and `-----END` lines).
3. Put it in the local `.env` (below), then delete the `.pem` from Downloads and empty the
   recycle bin.

The key is in PKCS#1 format (`BEGIN RSA PRIVATE KEY`), which codewarden accepts as is. Keys don't
expire; an App can hold up to 25. To rotate: generate a new key, deploy it everywhere it is
used, then delete the old one under the same section.

## Step 5: the local `.env`

`.env` is gitignored; `.env.example` lists every variable. Copy the three values in:

```bash
cp -n .env.example .env   # only if you have no .env yet
```

- `GITHUB_APP_ID=` the App ID.
- `GITHUB_WEBHOOK_SECRET=` the webhook secret.
- `GITHUB_APP_PRIVATE_KEY=` the key on one line, with each line break written as the two
  characters `\n` (codewarden turns them back into line breaks). This prints that form without
  writing it anywhere else; paste the output after the `=`:

  ```bash
  awk 'NF { sub(/\r$/, ""); printf "%s\\n", $0 }' ~/Downloads/<file>.pem; echo
  ```

Set all three or none: with only some set, the receiver refuses to start.

## Step 6: what happens to webhooks now

Nothing breaks. The deployed receiver has no App credentials yet, so it answers every webhook
with 503, and GitHub records those deliveries as failed (see the App's **Advanced** tab). GitHub
may send a `ping` delivery when the App is created; its docs say a ping is sent when a webhook
is created, but don't say so for App registration (**verify when registering**). A failed ping
is harmless.

Don't add the App credentials to Vercel yet. They go in with `DATABASE_URL` and the
`TEMPORAL_*` variables in task 8.2a, when the receiver can dedupe deliveries and start
workflows. Until then the 503s are expected.

## Later: where else each value goes

| Value                    | Local `.env` (now) | Vercel production, project `codewarden` (task 8.2a) | Worker host (task 8.2) |
| ------------------------ | ------------------ | --------------------------------------------------- | ---------------------- |
| `GITHUB_APP_ID`          | Yes                | Yes, type Secret                                    | Yes                    |
| `GITHUB_APP_PRIVATE_KEY` | Yes                | Yes, type Secret                                    | Yes                    |
| `GITHUB_WEBHOOK_SECRET`  | Yes                | Yes, type Secret                                    | No                     |

On Vercel, add each one from the repo root with the value piped in, so it never appears in
argv, the terminal or shell history (CLAUDE.md "Deployment"). In Git Bash, copy the value from
the password manager and pipe the clipboard:

```bash
cat /dev/clipboard | npx --yes vercel@65.12.1 env add GITHUB_WEBHOOK_SECRET production --sensitive
```

The private key can go in as the multi-line PEM text; codewarden accepts both forms.

Vercel's docs (2026-08) describe two types, Config and Secret, set with `--type secret` or
inferred from `--sensitive`; **verify** which flag `vercel@65.12.1 env add --help` lists. A
Secret can't be read back after saving, which is what we want.

## Step 7: installing the App (2026-11-28, task 8.3)

Not now: installing before the worker runs only produces failed deliveries. When it's time:
the App's public page → **Install** → choose the account → **Only select repositories** →
meetai and ai-saas-platform (and the throwaway test repo from task 4.9). Never "All
repositories".

## If something leaks

- **Private key:** generate a new key, update every place in the table above, delete the old key
  on the App settings page. Installation tokens made with the old key expire within an hour.
- **Webhook secret:** generate a new one, set it in the App's settings (**Webhook secret** →
  **Edit**) and everywhere in the table at the same time; deliveries in between fail with 401
  and can be redelivered from the **Advanced** tab.
