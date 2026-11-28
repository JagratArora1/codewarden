# Installing and using codewarden

codewarden runs three security scanners (Semgrep for code, gitleaks for secrets, OSV-Scanner for
vulnerable dependencies), turns their output into one list of findings, and can ask a model to
triage each finding. You can use it in three ways:

| Way                                    | What you get                                                                 | You need                                                  |
| -------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------- |
| [A. The CLI](#a-the-cli)               | `codewarden scan <dir or diff>` in a terminal or CI job: text, JSON or SARIF | Node.js 24 and the three scanners (or Docker)             |
| [B. The MCP server](#b-the-mcp-server) | `scan_repo`, `scan_diff`, `explain_finding` tools in Claude Code or Cursor   | Node.js 24 and the three scanners (or Docker)             |
| [C. The GitHub App](#c-the-github-app) | A check run and one review with inline comments on every pull request        | Node.js 24, Docker, and a GitHub App you register (5 min) |

Model triage is optional in all three. Without an API key, codewarden still scans and reports
every finding, clearly marked as unreviewed scanner output.

> **Use your own API key.** codewarden ships with no model access and no shared key. Triage calls
> go to the provider with the key you set, and the provider bills that key's account. The App
> that reviews the maintainer's repositories is private and its key is used only there; for your
> repositories, register your own App (part C) with your own key. See
> [Model triage](#model-triage-optional) for the spending limits.

The commands below are written for macOS, Linux and Git Bash on Windows; differences for Windows
are called out.

## 1. Get codewarden

The repository is private for now: ask the owner for access first.

```bash
git clone https://github.com/JagratArora1/codewarden.git
cd codewarden
npm ci            # installs exactly what package-lock.json pins; install scripts are disabled
npm run build     # compiles every package into dist/
```

You need **Node.js 24** (`.nvmrc`) and npm 11 or later. To check that everything works:
`npm run check` (formatting, lint, typecheck, build and about 870 tests; a few minutes).

## 2. Install the scanners

codewarden runs the scanners in one of two modes, set by `CODEWARDEN_SANDBOX`:

- **`docker` (recommended, and the only mode for the GitHub App):** the scanners run inside a
  locked-down container with no network, a read-only filesystem and CPU, memory and time limits.
  You only need Docker; the image bundles pinned versions of all three scanners.
- **`local` (development):** the scanners run as ordinary processes on your machine, with your
  permissions. Install them yourself.

### Docker mode

Install Docker Desktop (Windows, macOS) or Docker Engine (Linux), then build the image and the
offline vulnerability database that OSV-Scanner uses inside the sandbox:

```bash
npm run sandbox:build                              # image codewarden-scanners:local
npm run osv-db:refresh -- .codewarden/osv-db npm   # refresh weekly
```

Set in `.env`: `CODEWARDEN_SANDBOX=docker` and `CODEWARDEN_OSV_DB_DIR` to the **absolute** path
of `.codewarden/osv-db`.

### Local mode

codewarden is tested with these exact versions:

| Scanner     | Version | Install                                                                                                |
| ----------- | ------- | ------------------------------------------------------------------------------------------------------ |
| Semgrep     | 1.184.0 | `python -m pip install semgrep==1.184.0` (in a virtual environment; Windows: see [SETUP.md](SETUP.md)) |
| gitleaks    | 8.30.1  | `go install github.com/zricethezav/gitleaks/v8@v8.30.1`                                                |
| OSV-Scanner | 2.7.0   | `go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.7.0`                                   |

The Go tools need Go installed and `$(go env GOPATH)/bin` on your `PATH`. If a scanner isn't on
`PATH`, point codewarden at it in `.env`: `CODEWARDEN_SEMGREP_BIN`, `CODEWARDEN_GITLEAKS_BIN`,
`CODEWARDEN_OSV_SCANNER_BIN`. In local mode OSV-Scanner asks the public OSV API about package
names and versions; Docker mode uses the offline database instead.

## 3. Configure

```bash
cp .env.example .env
```

`.env.example` lists every variable with a comment. `.env` is gitignored; never commit it. Which
ones matter depends on how you use codewarden; each section below names them.

## A. The CLI

```bash
node packages/cli/dist/bin.js scan path/to/repo                       # scan a whole directory
node packages/cli/dist/bin.js scan change.diff --root path/to/repo    # only lines a diff adds
node packages/cli/dist/bin.js scan path/to/repo --format sarif > results.sarif
node packages/cli/dist/bin.js scan --help                             # every option
```

To get a `codewarden` command instead, run `npm link` once inside `packages/cli`. From source,
without building: `npm run dev:cli -- scan <path>`.

- **Formats:** `--format text` (default), `json` or `sarif` (SARIF 2.1.0, for GitHub code scanning
  and other tools).
- **Exit codes:** `0` every scanner ran and nothing reached `--fail-on` (default `high`); `1` at
  least one finding did; `2` a usage or configuration error, or a scanner failed. An incomplete
  scan is never reported as clean, so the CLI is safe as a CI gate.
- **Diffs:** a file argument is read as a unified diff (`git diff`, `git format-patch`, `diff -u`)
  of the repository at `--root`, and only findings on added lines are reported.
- **Suppressions:** `nosemgrep`, `gitleaks:allow` and `osv-scanner.toml` in the scanned code are
  ignored by default, because scanned code is untrusted; `--honour-suppressions` respects them.

Try it on the deliberately vulnerable fixture app:

```bash
npm run fixtures:plant      # plants the fixture's fake secret (gitignored)
node packages/cli/dist/bin.js scan packages/core/src/fixtures/vulnerable-app
```

## B. The MCP server

The MCP server exposes codewarden to an AI coding assistant over stdio. Full setup, including
Cursor and every option: [MCP.md](MCP.md). For Claude Code, after `npm run build`:

```bash
claude mcp add --scope user \
  --env CODEWARDEN_MCP_ALLOWED_ROOTS=/absolute/path/to/your/projects \
  --env CODEWARDEN_SANDBOX=docker \
  --transport stdio \
  codewarden -- node /absolute/path/to/codewarden/packages/mcp-server/dist/bin.js
```

- It scans only inside `CODEWARDEN_MCP_ALLOWED_ROOTS` (absolute paths, separated by `:`, or `;`
  on Windows). Every request is checked against them by real path, so symlinks can't escape.
- Its results are redacted and marked as untrusted data, and it never changes files.
- `CODEWARDEN_MCP_SESSION_BUDGET_USD` caps model spend per session when triage is on.

## C. The GitHub App

The App reviews pull requests on repositories where you install it: a `codewarden` check run, and
one review per commit with inline comments on the lines the PR changed. It needs four parts
running: a webhook receiver, a relay that brings GitHub's webhooks to your machine, a worker that
checks out and scans the code in the Docker sandbox, and Postgres plus Temporal (started for you
by Docker Compose). Today these run on one machine of yours; a hosted deployment is planned.

1. **Docker mode first:** do "Docker mode" in section 2 (the image and the offline database).
2. **Register your own App** (about 5 minutes, with your browser signed in to GitHub):

   ```bash
   npm run setup:app
   ```

   It creates a smee.io relay channel, opens GitHub's App registration form already filled in
   (permissions: contents read, pull requests write, checks write; events: pull request and pull
   request review comment), and writes the App ID, private key and webhook secret into `.env`.
   It prints no secret. The manual path, field by field: [GITHUB_APP.md](GITHUB_APP.md).

3. **Set in `.env`:** `CODEWARDEN_SANDBOX=docker`, `CODEWARDEN_OSV_DB_DIR` (absolute path) and
   `DATABASE_URL=postgres://codewarden:codewarden-local-dev@127.0.0.1:5432/codewarden` (the
   Compose Postgres). `TEMPORAL_ADDRESS` defaults to the Compose Temporal at `localhost:7233`.
4. **Start the services** (once per boot; it migrates the database and checks everything):

   ```bash
   npm run trial:start
   ```

5. **Start the three processes**, each in its own terminal:

   ```bash
   npm run dev:receiver     # webhooks on 127.0.0.1:3000
   npm run dev:webhooks     # the smee.io relay
   npm run dev:worker       # checkout, scan, review
   ```

   On Windows you can instead run all three hidden in the background with `npm run trial:run`
   (logs in `.codewarden/trial-logs/`).

6. **Check:** `npm run trial:health` prints one line per part and exits 0 when all are `OK`.
7. **Install the App** on the repositories you want reviewed: on GitHub, open your App's settings
   → **Install App** → your account → **Only select repositories**.
8. **Open a pull request.** The review arrives in about 5 minutes on a desktop machine (the
   sandboxed scan dominates). Draft PRs are skipped until they are marked ready for review.

What it does with your code: it checks out the PR's head and base commits into a temporary
workspace, runs no hooks and no code from the repository, scans in the sandbox, and deletes the
workspace. The installation token never appears in a command line. Details and the threat model:
[ARCHITECTURE.md §8](ARCHITECTURE.md#8-security-and-threat-model).

**Reviewer feedback:** reply to a codewarden comment with `/codewarden fp <reason>` (false
positive) or `/codewarden tp <reason>` (true positive). Only people with write access are
counted, and the replies can become evaluation cases after a person confirms them.

## Model triage (optional)

Set your own `ANTHROPIC_API_KEY` in `.env` to let Claude triage each finding: true or false
positive, severity, exploitability, an explanation and a minimal fix, validated against a schema
before anything is shown. To use OpenAI instead, set `CODEWARDEN_TRIAGE_PROVIDER=openai` and your
own `OPENAI_API_KEY`. Secrets and scanner-critical findings can never be dismissed by the model.
Without a key, triage is off and findings are posted as unreviewed scanner output.

You pay the provider for every triage call made with your key. Limits on that spending:

- Per PR (`CODEWARDEN_MAX_COST_USD_PER_PR`) and per installation per day
  (`CODEWARDEN_DAILY_BUDGET_USD`, with `DATABASE_URL`).
- A lifetime cap across every process sharing the ledger (`CODEWARDEN_LIFETIME_BUDGET_USD`,
  default US$1 for OpenAI; see `.env.example`).
- Pull requests from forks are scanned only and never triaged (D85), so anyone who can open a PR
  on a public repository can't spend your key. Their findings are posted as unreviewed scanner
  output.
- Triage sends redacted code excerpts to the provider, under your account's data-retention terms.

## Troubleshooting

| Symptom                                                 | What to do                                                                                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `trial:health` shows `PROBLEM`                          | Each line says what to fix (a missing variable, Docker not running, an OSV database older than 7 days).                                     |
| A PR got no review                                      | Check that the receiver, relay and worker are running (`trial:health`), then close and reopen the PR: `reopened` starts a review again.     |
| The CLI exits with 2: "scanner failed"                  | A scanner isn't installed or isn't on `PATH`; set `CODEWARDEN_*_BIN`, or use Docker mode.                                                   |
| Reviews stop after Docker Desktop restarts              | Postgres and Temporal restart with Docker; the three processes don't. Start them again (step 5), then reopen any PR that missed its review. |
| Git Bash turns `/data` into `C:/Program Files/Git/data` | Prefix the command with `MSYS_NO_PATHCONV=1`.                                                                                               |

## Removing it

Uninstall the App from your repositories (GitHub → Settings → Applications), delete the App if
you registered one, then `docker compose down -v` (removes the Postgres and Temporal data) and
delete the `codewarden` folder.
