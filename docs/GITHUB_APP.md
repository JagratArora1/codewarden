# Registering the codewarden GitHub App

PLAN.md task 4.1. Jagrat follows this once, by hand, in a browser and an editor. It takes about
20 minutes, and no step needs the rest of M4 to be finished.

**How webhooks reach codewarden in v0.1 (D37).** For the trial (2026-11-28 to 2026-12-01)
everything runs on Jagrat's PC: the local webhook receiver, the worker, the scanner sandbox,
Postgres and Temporal. GitHub can't reach a PC directly, so the App's webhook URL is a
[smee.io](https://smee.io) channel, and a small relay on the PC (`npm run dev:webhooks`) passes
each delivery on to the local receiver. The Vercel URL (`https://codewarden-theta.vercel.app`)
is for a later hosted deployment; see "Later: a hosted deployment" at the end.

```text
GitHub ──POST──▶ smee.io channel ──stream──▶ npm run dev:webhooks ──POST──▶ npm run dev:receiver
                                                (relay, on the PC)          (127.0.0.1:3000/webhooks)
```

Checked on 2026-11-24 against GitHub's docs ("Registering a GitHub App", "Managing private keys
for GitHub Apps", "Webhook events and payloads", "Validating webhook deliveries", and the
smee.io steps in "Building a GitHub App that responds to webhook events"). Anything the docs
didn't confirm is marked **verify when registering**: check it in the form and fix this guide if
it differs.

## Keeping the values safe

- Every secret goes into two places only: a password manager entry (for example "codewarden
  GitHub App") and the gitignored `.env` at the repo root, which you edit yourself in an editor.
- Never paste a value into a chat, an issue, a commit or a Claude Code session, and don't run
  a command that prints a secret inside a Claude Code session (its output becomes part of the
  conversation). The commands below that print something are meant for your own terminal.
- codewarden's logs never contain these values, and configuration errors name the variable,
  never its value.

## What you end up with

| Value                  | Where it comes from                                       | Secret?      | `.env` variable                        |
| ---------------------- | --------------------------------------------------------- | ------------ | -------------------------------------- |
| smee.io channel URL    | smee.io, "Start a new channel"                            | Confidential | `CODEWARDEN_WEBHOOK_PROXY_URL`         |
| Webhook secret         | You generate it                                           | Yes          | `GITHUB_WEBHOOK_SECRET`                |
| App ID (a number)      | App settings → General → "About" → "App ID"               | No           | `GITHUB_APP_ID`                        |
| Private key (`.pem`)   | App settings → General → "Private keys" (downloaded once) | Yes          | `GITHUB_APP_PRIVATE_KEY`               |
| App slug (name in URL) | The App's public page, `github.com/apps/<slug>`           | No           | None; comments appear as `<slug>[bot]` |

The settings page also shows a "Client ID" and offers "Client secrets". codewarden signs its
App tokens with the App ID and never signs users in (OAuth), so it needs neither. Don't generate
a client secret.

## Quick path: `npm run setup:app`

This command does steps 0 to 5 for you through GitHub's App manifest flow ("Registering a GitHub
App from a manifest"). Run it from the repo root, with your browser signed in to GitHub:

```bash
npm run setup:app            # or choose the name: npm run setup:app -- --name <name>
```

1. It creates a smee.io channel (or reuses `CODEWARDEN_WEBHOOK_PROXY_URL` from `.env`) and opens
   a local page at `http://127.0.0.1:<port>/`.
2. Click **Continue to GitHub**. GitHub shows the registration form filled in with the settings
   from step 2: name, homepage, the webhook URL, the four permissions, the two events, and the
   App private to your account. Check them against step 2 below.
3. Click **Create GitHub App**. GitHub sends you back to the local page. The script exchanges
   GitHub's one-time code (valid for an hour) for the App ID, the private key and a webhook
   secret GitHub generated, and writes them, with the channel URL, into `.env` (created from
   `.env.example` if missing). It prints no secret, so it can run inside a Claude Code session.
4. Copy the four values from `.env` into your password manager. GitHub also creates a client
   secret, which codewarden never stores.

The script refuses to run if `.env` already holds App credentials, and gives up after 15
minutes. Checked on the real registration (2026-11-24), where GitHub's docs say nothing: GitHub
accepts the `http://127.0.0.1` redirect, and the webhook secret it generated had 40 characters
(codewarden needs 32 or more; if one is ever shorter, the script writes its own to `.env` and
tells you to paste it into the App's **Webhook secret** setting). The App is registered as
**codewarden-review**: GitHub reserves `codewarden` for the account of that name.

Then continue with step 6. Steps 0 to 5 below are the manual route.

## Step 0: prepare `.env`, the webhook secret and the smee.io channel

1. If the repo has no `.env` yet, create it from the example (from the repo root, in Git Bash):

   ```bash
   cp -n .env.example .env
   ```

2. Generate the webhook secret (64 hex characters, 256 bits of randomness) in your own terminal:

   ```bash
   openssl rand -hex 32
   ```

   Put it in the password manager and after `GITHUB_WEBHOOK_SECRET=` in `.env`. codewarden
   rejects secrets shorter than 32 characters.

3. Create the smee.io channel: open https://smee.io, click **Start a new channel**, and copy the
   URL shown as "Webhook Proxy URL" (`https://smee.io/<random id>`). Put it in the password
   manager and after `CODEWARDEN_WEBHOOK_PROXY_URL=` in `.env`.

   Treat the channel URL as confidential: anyone who has it can watch the deliveries relayed
   through it (repository and pull request metadata, not code). They can't forge one, though:
   the receiver checks GitHub's signature on every delivery, and a relayed forgery gets 401.
   GitHub's docs say smee.io is for development, not production, which is why it is only used
   for the trial on the PC. If the URL leaks, create a new channel and update the App's
   **Webhook URL** and `.env`.

## Step 1: open the form

GitHub → your profile picture → **Settings** → **Developer settings** (bottom of the left
sidebar) → **GitHub Apps** → **New GitHub App**. Register it on Jagrat's personal account, since
the repos it will review (meetai, ai-saas-platform) live there.

## Step 2: fill in the form

Fields in the order the form shows them:

| Field                                                      | Value                                                                                                                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **GitHub App name**                                        | `codewarden-review` (`codewarden` is reserved for the account of that name). Names are unique across GitHub, at most 34 characters, and can't be another account's name. |
| **Description**                                            | `AI security reviewer for pull requests: Semgrep, OSV-Scanner and gitleaks findings, triaged by Claude.`                                                                 |
| **Homepage URL**                                           | `https://codewarden-theta.vercel.app`                                                                                                                                    |
| **Callback URL**                                           | Leave empty (no user sign-in).                                                                                                                                           |
| **Expire user authorization tokens**                       | Leave as it is (selected). It only affects user tokens, which codewarden never requests.                                                                                 |
| **Request user authorization (OAuth) during installation** | Leave unselected.                                                                                                                                                        |
| **Enable Device Flow**                                     | Leave unselected.                                                                                                                                                        |
| **Setup URL**                                              | Leave empty.                                                                                                                                                             |
| **Redirect on update**                                     | Leave unselected.                                                                                                                                                        |
| Webhook **Active**                                         | Selected.                                                                                                                                                                |
| **Webhook URL**                                            | The smee.io channel URL from step 0 (not the Vercel URL, for now).                                                                                                       |
| **Webhook secret**                                         | The secret from step 0. Without one GitHub sends no `X-Hub-Signature-256` header, and codewarden rejects every unsigned delivery.                                        |
| **SSL verification**                                       | **Enable SSL verification** (the default).                                                                                                                               |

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
- **Pull request review comment**: for `/codewarden fp|tp <reason>` replies on codewarden's
  comments (task 7.1). An App registered before 2026-11-26 may lack it: open the App's settings
  → **Permissions & events** → **Subscribe to events**, tick **Pull request review comment** and
  save. It needs no new permission (pull requests write is already granted).

Leave every other event unselected. Not in the list, and needing nothing from you:

- `installation` and `installation_repositories` are delivered to every GitHub App
  automatically; GitHub's docs say "You cannot manually subscribe to this event."
- `check_run` and `check_suite`: GitHub's docs say apps with write access to Checks are
  subscribed automatically. The receiver acknowledges and ignores them.

### Where can this GitHub App be installed?

**Only on this account.**

Click **Create GitHub App**.

## Step 3: note the App ID

The App's settings page opens (later: **Settings** → **Developer settings** → **GitHub Apps** →
**Edit** next to the App). Copy the **App ID** from the "About" section into the password
manager and after `GITHUB_APP_ID=` in `.env`.

## Step 4: generate the private key

On the same settings page, scroll to **Private keys** and click **Generate a private key**
(GitHub's docs describe the path as **Credentials** → **Key pairs** → **New key**; **verify
when registering** which labels the page shows). A `.pem` file downloads. GitHub keeps only the
public half, so this file is the only copy.

1. Optional: check that the file matches the key GitHub lists by comparing the SHA-256
   fingerprint GitHub shows next to the key with this (it prints only a fingerprint of the
   public half):

   ```bash
   openssl rsa -in ~/Downloads/<file>.pem -pubout -outform DER | openssl sha256 -binary | openssl base64
   ```

2. Save the whole file in the password manager (as an attachment, or its full text including
   the `-----BEGIN` and `-----END` lines).
3. Open the `.pem` in an editor and paste its full text into `.env` inside double quotes, line
   breaks and all:

   ```text
   GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----
   (the lines of the key)
   -----END RSA PRIVATE KEY-----"
   ```

   Node's `--env-file` reads a double-quoted value across lines. A single line with each line
   break written as the two characters `\n` also works.

4. Delete the `.pem` from Downloads and empty the recycle bin.

The key is in PKCS#1 format (`BEGIN RSA PRIVATE KEY`), which codewarden accepts as is. Keys don't
expire; an App can hold up to 25. To rotate: generate a new key, put it everywhere it is used,
then delete the old one on the same page.

## Step 5: check `.env`

`.env` now holds `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` and
`CODEWARDEN_WEBHOOK_PROXY_URL`. Set the three App values together or not at all: with only some
set, the receiver refuses to start. `git status` must not list `.env` (it is gitignored).

## Step 6: run the relay and the local receiver

In two terminals at the repo root:

```bash
npm run dev:receiver   # the receiver on http://127.0.0.1:3000 (PORT in .env changes it)
npm run dev:webhooks   # relays the smee.io channel to http://127.0.0.1:3000/webhooks
```

Both read `.env`. The receiver listens on 127.0.0.1 only. The relay logs one line per delivery
with the receiver's status code and never prints the channel URL.

To check the path end to end: the App's settings → **Advanced** → **Recent Deliveries** → pick
a delivery (GitHub may have sent a `ping` when the App was created; its docs say a ping follows
webhook creation but don't mention App registration, so **verify when registering**) →
**Redeliver**. A correctly signed `ping` gets 200 and a badly signed delivery 401. A pull
request event gets 503 until the worker is wired in (task 4.4), and 202 after that.

smee-client re-serialises the JSON body before posting it to the receiver. GitHub's signature
covers the original bytes, so if a payload's encoding doesn't survive that round trip, its
delivery fails with 401. Checked: the App's creation `ping` (2026-11-24) and real
`pull_request` deliveries in the task 4.9 run (2026-11-25) all passed the signature check
through smee.io and the relay. Through the
API (`GET /app/hook/deliveries`), delivery IDs are larger than 2^53: read them as strings, not
JavaScript numbers.

Deliveries only reach the PC while both commands run. Missed ones can be redelivered from
**Recent Deliveries**.

## Step 7: installing the App (2026-11-28, task 8.3)

The App's public page → **Install** → choose the account → **Only select repositories** → pick
the repositories. Never "All repositories". Since 2026-11-25 it is installed on the private
throwaway repository `codewarden-e2e` (task 4.9). meetai and ai-saas-platform follow on 11-28,
after the credentials are rotated (see STATUS.md).

## Step 8: running reviews on the PC

Every PR event on an installed repository is reviewed while these run. Start Docker Desktop
first, then from the repo root:

```bash
npm run trial:start      # once per boot: Postgres, Temporal, migrations, a preflight check
npm run dev:receiver     # terminal 1: webhooks on 127.0.0.1:3000
npm run dev:webhooks     # terminal 2: the smee.io relay
npm run dev:worker       # terminal 3: checkout, scan, review
npm run trial:health     # any time: is every part up?
```

For an unattended trial on Windows, `npm run trial:run` starts the receiver, relay and worker
as hidden background processes instead of three terminals (D76). It skips any that already run,
and each appends to `.codewarden/trial-logs/<name>.log` (gitignored). Processes started from a
Claude Code session stop when that session ends, so after a restart run `npm run trial:run`
again, or register it once to start at every logon (PowerShell, not as administrator; remove it
after the trial with `Unregister-ScheduledTask -TaskName codewarden-trial -Confirm:$false`):

```powershell
Register-ScheduledTask -TaskName codewarden-trial -Force `
  -Action (New-ScheduledTaskAction -Execute powershell.exe -WorkingDirectory (Get-Location) `
    -Argument '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File scripts/trial-run.ps1') `
  -Trigger (New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME") `
  -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -StartWhenAvailable)
```

To stop them, end the `node.exe` processes running `local.ts`, `forward-webhooks.ts` and
`apps/worker/src/main.ts` (Task Manager, or `Stop-Process`).

`npm run trial:start` does what these two did by hand, and you can still run them yourself:

```bash
docker compose up -d postgres temporal   # once per boot
npm run db:migrate                       # once, and after pulling new migrations
```

It runs `docker compose up --detach --wait` for Postgres and Temporal (it returns once Postgres
is healthy, within 3 minutes). It switches off compose's own reading of `.env`
(`COMPOSE_DISABLE_ENV_FILE=1`): compose would only use it for variables, which
`docker-compose.yml` doesn't have, and it quotes a line it can't parse, value included, in its
error. It applies pending migrations as `npm run db:migrate` does, waits up to a minute for
Temporal to answer, and checks everything below except the receiver. Then it prints the three
commands. Exit code 0 means every check passed; with 1, fix the lines marked
`PROBLEM` first. It doesn't start the three processes itself: from one script on Windows they
would share one console (three interleaved logs, and Ctrl+C reaching npm, tsx and node
unreliably) or need `cmd /c start` or Windows Terminal to open new windows. One terminal each
keeps every log readable and every process stoppable on its own.

All of them read `.env`. For the trial it sets `DATABASE_URL` to the docker-compose Postgres and
scans in the Docker sandbox (D57): `CODEWARDEN_SANDBOX=docker`, `CODEWARDEN_OSV_DB_DIR` for the
offline database, a 900 s scan timeout and 2 CPUs per scanner. The image and the database are
built once with `npm run sandbox:build` and `npm run osv-db:refresh -- .codewarden/osv-db npm`;
rerun the refresh weekly so dependency advisories stay current (`CODEWARDEN_OSV_DB_DIR` must be
that directory's absolute path).

`npm run trial:health` prints one line per check, `OK` or `PROBLEM` with what to do, and exits 0
only when all are OK:

| Check             | OK when                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `receiver`        | `GET http://127.0.0.1:<PORT>/healthz` answers 200 with webhooks configured                                                                        |
| `postgres`        | `DATABASE_URL` connects and `codewarden_migrations` holds every migration file, unchanged                                                         |
| `temporal`        | `TEMPORAL_ADDRESS` answers and the `TEMPORAL_NAMESPACE` namespace (default `default`) exists                                                      |
| `docker`          | `CODEWARDEN_SANDBOX` is `docker`, the daemon answers and `CODEWARDEN_SANDBOX_IMAGE` (default `codewarden-scanners:local`) exists                  |
| `osv database`    | every `all.zip` under `CODEWARDEN_OSV_DB_DIR` was refreshed less than 7 days ago (a refresh that finds an archive current also counts)            |
| `app credentials` | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` and `CODEWARDEN_WEBHOOK_PROXY_URL` are set, and the App values are well formed |

The check messages are fixed text: they name variables, never their values, and never print the
database URL, the smee.io channel or an error from a dependency. Besides them, `trial:start`
prints only migration names, an error's class and code, and on failure the end of compose's own
output (with `.env` switched off for compose). So both commands are safe to run inside a Claude
Code session. Nothing checks that the relay is connected (it has no local
endpoint): if deliveries don't arrive, look at its terminal, or redeliver one from the App's
**Recent Deliveries**.

What a review looks like (task 4.9, PR #1 on `codewarden-e2e`): a `codewarden` check run that
fails on a high finding, and one review from `codewarden-review[bot]` with inline comments on the
lines the PR added. A later push posts comments only for new findings. Without an Anthropic key,
findings are posted as unreviewed scanner output.

## Reviewer feedback replies (task 7.1)

Anyone with write, maintain or admin access can reply to a codewarden inline comment with
`/codewarden fp <reason>` (a false positive) or `/codewarden tp <reason>` (a real issue). The reason
is required, at most 400 characters, and secrets in it are redacted. The worker checks that the
parent comment is the App's own, checks the user's role through
`GET /repos/{owner}/{repo}/collaborators/{username}/permission`, stores the verdict in
`finding_feedback` (needs `DATABASE_URL` and `npm run db:migrate`) and reacts with 👍. Other
replies get no answer. `npm run eval:import-feedback` then turns the stored verdicts into
unconfirmed candidates in `evals/dataset/feedback/` for a person to confirm. In hosted mode the
same checks run in a `feedback.yml` Actions run instead of the worker (D83, below).

GitHub sends no webhook for reactions (the webhook events reference has no reaction event, and
`pull_request_review_comment` fires only on `created`, `edited` and `deleted`). With
`DATABASE_URL` set, the worker therefore starts an hourly Temporal cron workflow
(`feedback-reactions`, task 7.2) that reads 👍 and 👎 on codewarden's inline comments in PRs
it reviewed in the last 14 days and stores those from people with write access as `up` or
`down`. It writes nothing to GitHub. Only `fp`/`tp` replies become eval candidates for now. In
hosted mode `reactions.yml` runs the same poll every 6 hours against Neon, and a worker with
`CODEWARDEN_REVIEW_BACKEND=actions` doesn't start the cron (D83).

## If something leaks

- **Private key:** generate a new key, put it in `.env` (and anywhere else it is used), delete
  the old key on the App settings page. Installation tokens made with the old key expire within
  an hour.
- **Webhook secret and smee.io channel URL:** run `npm run app:rotate-webhook` from the repo
  root (D65). It creates a new smee.io channel and a new random secret, points the App at both
  through `PATCH /app/hook/config` (signed with the App's own key, so the key in `.env` must be
  valid), then writes both into `.env`. It prints no value. If GitHub refuses, `.env` is left as
  it was and the old pair keeps working; GitHub sometimes answers 500, so run it again. Then
  restart `npm run dev:receiver` and `npm run dev:webhooks`, and update the password manager.
  Deliveries sent between the switch and the restart fail and can be redelivered.

## Hosted mode: Vercel and GitHub Actions (D80, D83)

Reviews without the PC: the Vercel receiver verifies each webhook, dedupes it, applies the hourly
limit and writes the audit row in Neon, then dispatches `.github/workflows/review.yml` in the
codewarden repository. That workflow runs `npm run review:once` on a GitHub-hosted runner: the
same check run, checkout, Docker sandbox scan, triage and review as the Temporal worker, then the
runner is discarded. Free services only: Vercel Hobby, GitHub Actions minutes of the private
repository, Neon's free Postgres. The App keeps its three permissions; the dispatch uses a
separate fine-grained token.

Reviewer feedback works the same way (D83):

- **Replies:** a `/codewarden fp|tp <reason>` reply is verified, deduped and audited by the
  receiver, which dispatches `.github/workflows/feedback.yml` with the reply as 10 string inputs
  (the same token; no new permission). The run executes `npm run feedback:once`: the worker's
  `recordFeedback` checks (the parent is the App's finding comment, the user has write, maintain
  or admin access), then it stores the verdict in Neon, reacts 👍 and writes audit rows. A
  rejected reply is audited and gets no answer. The reason (already redacted) is visible as a run
  input in the codewarden repository's Actions tab, to people who can read that repository.
- **Reactions:** `.github/workflows/reactions.yml` runs `npm run reactions:once` every 6 hours (minute
  17, UTC) and on demand (**Actions → Reactions → Run workflow**, or
  `gh workflow run reactions.yml --repo JagratArora1/codewarden`). It reads 👍 and 👎 on
  codewarden's comments in PRs with a hosted review in the last 14 days (the `review.posted` audit
  rows in Neon) and writes nothing to GitHub.
- Both use the repository secrets `CODEWARDEN_APP_ID`, `CODEWARDEN_APP_PRIVATE_KEY` and
  `DATABASE_URL` from step 2; nothing new to set.

Values below come from the password manager. Copy each to the clipboard and pipe it, so it never
appears in argv, the terminal or shell history (Git Bash: `/dev/clipboard`).

### 1. Prerequisites

- The App is subscribed to **Pull request review comment** events (for feedback replies; the
  manifest lists it, check the App's settings page). `feedback.yml` and `reactions.yml` must be on
  `main`: a dispatch to a workflow file that isn't there gets 404, so the reply's delivery gets
  500 (redeliver it once the file is merged).
- This change is merged to `main`, and CI's **Publish the scanner image to GHCR** job has pushed
  `ghcr.io/<owner, lower case>/codewarden-scanners:main`. The package stays private; on its page
  (**Package settings → Manage Actions access**) the `codewarden` repository must be listed
  with read access (it is linked through the image's source label; **verify** on first use).
- Neon has every migration (`0002` adds `finding_feedback`, `0003_triage_spend.sql` the spend
  ledger). From the repo root,
  with the Neon URL only in this process's environment (an existing variable wins over `.env`):

  ```bash
  DATABASE_URL="$(cat /dev/clipboard)" npm run db:migrate
  ```

- Only if hosted triage will use OpenAI: copy this PC's lifetime spend into Neon once, so the
  lifetime cap (US$2, D82) continues from it (D77). It inserts each ledger entry once, so running it again is
  harmless and picks up later PC spend; until it has run, hosted triage refuses paid calls.

  ```bash
  DATABASE_URL="$(cat /dev/clipboard)" npm run ledger:import-file
  ```

  After that, don't run paid triage on the PC while hosted mode is on: the PC's file ledger
  doesn't see hosted spend. Run the import again after any PC spend.

### 2. Repository secrets and variables (codewarden repository)

GitHub refuses secret names that start with `GITHUB_`, so the App's are stored as
`CODEWARDEN_APP_*` and mapped in `review.yml`:

```bash
cat /dev/clipboard | gh secret set CODEWARDEN_APP_ID --repo JagratArora1/codewarden
cat /dev/clipboard | gh secret set CODEWARDEN_APP_PRIVATE_KEY --repo JagratArora1/codewarden   # the PEM, multi-line
cat /dev/clipboard | gh secret set DATABASE_URL --repo JagratArora1/codewarden                 # Neon
# Optional, triage with OpenAI under the lifetime cap (needs step 1's import):
cat /dev/clipboard | gh secret set CODEWARDEN_OPENAI_API_KEY --repo JagratArora1/codewarden
gh variable set CODEWARDEN_TRIAGE_PROVIDER --repo JagratArora1/codewarden --body openai
```

Without the OpenAI secret and variable, triage is off and reviews post unreviewed findings.

### 3. The dispatch token

A fine-grained personal access token (**Settings → Developer settings → Fine-grained tokens**):
resource owner Jagrat, **Only select repositories:** `codewarden`, repository permission
**Actions: Read and write** and nothing else. It can start (and cancel) workflow runs in
codewarden and nothing more.

**Renewal:** the token has an expiry date (90 days was chosen on 2026-11-28). Once it expires, the
dispatch fails with 401, so the receiver answers webhooks with 500 and no review runs (the log
shows `status: 401`). Before that date, create a new token with the same settings, replace the
Vercel variable (`$V env rm CODEWARDEN_DISPATCH_TOKEN production --yes`, then the `env add` line
below), redeploy (an env change applies only to new deployments) and delete the old token. GitHub
emails the owner a few days before a token expires.

### 4. Vercel environment variables (production, project `codewarden`)

```bash
V="npx --yes vercel@65.12.1"
cat /dev/clipboard | $V env add GITHUB_APP_ID production --sensitive
cat /dev/clipboard | $V env add GITHUB_APP_PRIVATE_KEY production --sensitive
cat /dev/clipboard | $V env add GITHUB_WEBHOOK_SECRET production --sensitive
cat /dev/clipboard | $V env add DATABASE_URL production --sensitive          # Neon, pooled
cat /dev/clipboard | $V env add CODEWARDEN_DISPATCH_TOKEN production --sensitive
printf 'actions' | $V env add CODEWARDEN_REVIEW_BACKEND production
printf 'JagratArora1/codewarden' | $V env add CODEWARDEN_DISPATCH_REPO production
```

**Verify** that `vercel@65.12.1 env add --help` still lists `--sensitive` (Vercel's docs also
describe `--type secret`). All three App credentials go in or none (a partial set makes the
receiver refuse to start). The
receiver uses the webhook secret; the private key is only validated there. Env changes apply to
new deployments: push to `main` (CI deploys) or run the manual deploy from CLAUDE.md. Then
`curl https://codewarden-theta.vercel.app/healthz` must show `"webhooks":"configured"`.

### 5. Switch the App's webhook URL

On the App's settings page (**Webhook URL**), replace the smee.io channel with
`https://codewarden.jagratarora.com/webhooks` and save; the webhook secret stays the same. Then
stop the PC's receiver, relay and worker if they run. To check: reopen a PR on an installed
repository; the codewarden repository's **Actions** tab shows a **Review** run named after the
PR, and the PR gets the `codewarden` check run and review a few minutes later. A failed run
concludes the check run `neutral` ("Review failed"); redeliver the webhook or reopen the PR to
run it again (a finished review is not repeated for the same commit). To check feedback, reply
`/codewarden tp <reason>` to a codewarden inline comment as a user with write access: a
**Feedback** run appears and the reply gets 👍 within a minute or two; **Actions → Reactions →
Run workflow** runs a reaction poll at once.

### Rollback to the PC

1. On the App's settings page, set the Webhook URL back to the smee.io channel
   (`CODEWARDEN_WEBHOOK_PROXY_URL` in `.env`).
2. On the PC: `npm run trial:run` (or the three commands of step 8), then `npm run trial:health`.
3. Optional: `npx --yes vercel@65.12.1 env rm CODEWARDEN_REVIEW_BACKEND production` and redeploy,
   so a stray delivery to Vercel gets 503 instead of a dispatch.

Nothing else changes: the PC's `.env` keeps `CODEWARDEN_REVIEW_BACKEND` unset (Temporal), so the
worker starts its reaction cron again. `reactions.yml` keeps polling Neon, which then gets no new
reviews, so it soon finds nothing; to stop it,
`gh workflow disable reactions.yml --repo JagratArora1/codewarden` (`enable` to resume).

### Limits

- **Run time and minutes:** each review installs dependencies, pulls a 1.9 GB image and scans;
  **measure** the first runs. Since 2026-11-30 the codewarden repository is public, where
  standard GitHub-hosted runners are free (D87). While it was private, GitHub Free had a monthly quota (an included
  amount of US$12 a month on the current plan, about 2,000 Linux minutes at US$0.006 a minute;
  **verify** on the billing page). GitHub rounds each job up to a whole minute, so the reaction
  poll (every 6 hours) costs at least 4 minutes a day (about 120 a month) even when it finds
  nothing (a 2026-11-28 review run spent 5 s on `npm ci`, so a poll should take well under a
  minute; **measure**). Each feedback reply costs about one minute. To poll less often, change the
  `cron` line in `reactions.yml` (for example `17 */3 * * *`).
- **Schedules:** GitHub runs scheduled workflows from the latest commit on the default branch,
  may delay them or drop some under heavy load, and disables them in a public repository after
  60 days without activity (GitHub's docs as of 2026-11-28 state the rule for public repositories
  only; codewarden is private). A disabled workflow is re-enabled with
  `gh workflow enable reactions.yml --repo JagratArora1/codewarden`. A poll that fails is retried
  in the run (3 attempts) and the next hour's run picks up whatever was missed.
- **Concurrency:** one review per (repository, PR, head commit) at a time; different PRs run in
  parallel on separate runners.
