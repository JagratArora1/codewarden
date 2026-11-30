# New machine setup

This lists everything you need to set up again to work on codewarden on a new computer, and what you can skip. The commands are for Windows 11, which this project was set up on; macOS and Linux use the same tools.

## Already set up (lives on GitHub or Vercel)

- **Code, history, docs and CI:** the public repo `JagratArora1/codewarden` on GitHub (private until 2026-11-30, D87).
- **Deploy settings:** the `VERCEL_TOKEN` secret and the `VERCEL_ORG_ID` / `VERCEL_PROJECT_ID` variables are stored in the GitHub repo, so pushes to `main` keep deploying without any local setup.
- **The Vercel project:** `codewarden` (scope `jagrat-aroras-projects`), with production at https://codewarden-theta.vercel.app.
- **Context for Claude:** CLAUDE.md and `docs/` (STATUS, PLAN, ARCHITECTURE, DECISIONS). Claude Code's own memory stays on the old machine, so anything a session needs to know must be in these files.

## 1. Base tools

| Tool                                | Version                        | Windows install                                                 |
| ----------------------------------- | ------------------------------ | --------------------------------------------------------------- |
| Git for Windows (includes Git Bash) | recent                         | `winget install Git.Git`                                        |
| GitHub CLI                          | 2.x                            | `winget install GitHub.cli`                                     |
| Node.js                             | 24.22.1 (pinned in `.nvmrc`)   | the .msi from https://nodejs.org/dist/v24.22.1/, or nvm-windows |
| npm                                 | bundled npm works; 12.2.1 used | optional: `npm install -g npm@12.2.1`                           |
| Claude Code                         | latest                         | the VS Code extension or the CLI, then sign in                  |

The 14-day rule applies to tools as well as packages: install a release that was published at least 14 days ago.

Then sign in and configure git:

```bash
gh auth login                               # GitHub.com, HTTPS, log in with a browser
gh auth refresh -h github.com -s workflow   # needed to push changes to .github/workflows
gh auth setup-git                           # git uses the gh login
git config --global user.name "JagratArora1"
git config --global user.email "<your GitHub email or no-reply address>"
```

## 2. Tools for this project

| Tool                   | When             | Install                                                              |
| ---------------------- | ---------------- | -------------------------------------------------------------------- |
| Go 1.27.3              | M1 (scans)       | https://go.dev/dl/ (put `go\bin` and `%USERPROFILE%\go\bin` on PATH) |
| gitleaks v8.30.1       | M1               | `go install github.com/zricethezav/gitleaks/v8@v8.30.1`              |
| OSV-Scanner v2.7.0     | M1               | `go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.7.0` |
| Semgrep 1.184.0        | M1               | native Windows in a venv (below), Docker (the scanner image), or WSL |
| Temporal CLI           | M4               | for `temporal server start-dev`; pick a release at least 14 days old |
| Docker Desktop + WSL 2 | M6 (M4 optional) | see "Docker" below                                                   |

On the original machine, Go was unpacked to `%USERPROFILE%\sdk\go` and both `%USERPROFILE%\sdk\go\bin` and `%USERPROFILE%\go\bin` were added to the user PATH. In Git Bash, if `go` isn't found, run `export PATH="$HOME/sdk/go/bin:$HOME/go/bin:$PATH"`.

**Semgrep on native Windows** (verified 2026-11-24 with Python 3.15.1; the Windows wheel ships `semgrep-core.exe`). Install into a virtual environment under the gitignored `.codewarden/`, wheels only, with pip's upload cutoff applying the 14-day rule to every dependency. Semgrep pins `ruamel.yaml.clib==0.2.15` and `pywin32==311`, which have no Python 3.15 wheels, so install Semgrep without dependencies and then its dependencies with those two adjusted (`ruamel.yaml.clib` is an optional speed-up of `ruamel.yaml`; `pywin32` 312 replaces 311). The dependency list is Semgrep's own `Requires-Dist` metadata:

```bash
python -m venv .codewarden/venvs/semgrep
V=.codewarden/venvs/semgrep/Scripts
$V/python -m pip install --only-binary=:all: --uploaded-prior-to P14D --no-deps semgrep==1.184.0
$V/python -c "from importlib.metadata import requires; print('\n'.join(r for r in requires('semgrep') if 'extra ==' not in r))"
# install that list with the same flags, minus ruamel.yaml.clib and with pywin32==312
SEMGREP_SEND_METRICS=off $V/semgrep --version   # 1.184.0
```

With an older Python (3.12 or 3.13) the plain `pip install --only-binary=:all: --uploaded-prior-to P14D semgrep==1.184.0` should work without the adjustments (not tried).

## 3. Clone, install and check

```bash
git clone https://github.com/JagratArora1/codewarden.git
cd codewarden
npm ci
npm run check      # format, lint, typecheck, build, tests: must pass before you start
```

## 4. Local secrets (`.env`)

Run `cp .env.example .env`. The file lists every variable. You only need secrets from the milestone that uses them. Store them in a password manager, never in git:

| Variable                                                           | Needed from | Where it comes from                                            |
| ------------------------------------------------------------------ | ----------- | -------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`                                                | M2 (2.9)    | the Anthropic Console (set a spend limit), or `ant auth login` |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` | M4          | registering the GitHub App: [GITHUB_APP.md](GITHUB_APP.md)     |
| `DATABASE_URL`                                                     | M4          | Neon (or local Postgres in Docker)                             |
| `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE`, `TEMPORAL_API_KEY`       | M4          | Temporal Cloud (or the local dev server)                       |

Production values belong in Vercel's environment variables (and, later, the worker host's), not in local files.

## 5. Docker (from M6; optional earlier)

1. As admin, run `wsl --install --no-distribution`, then restart.
2. Install Docker Desktop (the original machine used 4.98.0), open it once and accept the terms. Check it with `docker run --rm hello-world`.
3. Optional, on a 16 GB laptop: create `%USERPROFILE%\.wslconfig` with the contents below, then run `wsl --shutdown`:

   ```ini
   [wsl2]
   memory=6GB
   processors=4
   swap=4GB
   ```

## 6. Manual Vercel deploys (optional)

CI deploys after every green push to `main`, so a manual deploy is only for emergencies. See CLAUDE.md, "Deployment", for the exact commands.

- Log in once with `npx --yes vercel@65.12.1 login`, then run `vercel link` from the repo root.
- `vercel link` writes a `.env.local` file containing a token. Delete it, and never commit `.vercel/`.

If the Vercel token ever expires, create a new one at vercel.com/account/settings/tokens. Then update the secret with `gh secret set VERCEL_TOKEN --repo JagratArora1/codewarden`, and do the same for the other repos that use it.

## 7. Continue building

Open the folder in VS Code (or run `claude` in it) and say "continue". CLAUDE.md loads `docs/STATUS.md` automatically, and the session picks up the next task in `docs/PLAN.md`.
