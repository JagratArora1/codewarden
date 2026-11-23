# Status

**Current milestone:** M1 (scanner adapters, SARIF, finding model, CLI `scan`). M0 is complete.

**Live:** https://codewarden-theta.vercel.app (Vercel project `codewarden`): the webhook receiver, health check only; webhooks answer 503 until the App exists.

## Last session (2026-11-23): Vercel CD for the webhook receiver

- Earlier the same day, M0: the npm-workspaces monorepo on Node 24 with TypeScript 6.0.3 strict, ESLint 10 typed linting, Prettier, Vitest 5, CI and the planning docs.
- Added the Hono receiver in `apps/github-app` (`hono@4.13.17`): `GET /`, `GET /healthz`, `POST /webhooks` with raw-body HMAC verification; 503 with no App credentials, fail-closed on a partial setup (D21). 54 tests across 9 files.
- Created the Vercel project (root `apps/github-app`, Hono preset, Node 24.x, no Git connection) and did the first production deploy from the CLI; curl confirms `/` and `/healthz` 200, `POST /webhooks` 503, compiled files 404, and per-deployment URLs behind Vercel Authentication.
- CD in `ci.yml`: after the check job, PRs get a preview and `main` gets production plus a `/healthz` smoke check; both skip with a notice until `VERCEL_TOKEN` exists. Repo variables `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` are set.
- Docs: ARCHITECTURE §13 (what runs where; the worker and the sandbox can't run on Vercel), DECISIONS D21, PLAN (8.0 done, 4.2 partly done, 8.2a/8.2b added), CLAUDE.md Deployment section.

## Next task

PLAN.md task **1.1**: the finding model in `packages/core/src/finding.ts` (zod schema, types, stable fingerprint, severity mapping) with tests.

## Open issues and blockers

- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (DECISIONS D15). Remove the override when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- Semgrep may not run natively on Windows; task 1.3 may need WSL or Docker (ARCHITECTURE §12.3).
- Semgrep registry rule licensing for a hosted service is undecided (ARCHITECTURE §12.1).
- Verify in M2: `fallbacks` with `messages.parse` in SDK 1.6.0, and which JSON Schema constraints structured outputs enforce.
- The CI deploy jobs have not run yet (no token). Their first run will show whether `vercel deploy --json` output parses as expected.

## Jagrat must do

- **Vercel token:** create a token at vercel.com/account/tokens (scope: Jagrat Arora's projects) and add it as the `VERCEL_TOKEN` repo secret. Deploys start on the next push to `main`.
- **Anthropic API key** (needed from task 2.9; evals in M3 cost money, so set a spend limit in the Console). `ant auth login` also works.
- **GitHub App registration** (M4, task 4.1): permissions contents read, pull requests write, checks write.
- **Temporal:** Temporal Cloud account, or Docker for the self-hosted dev server (M4). `temporal server start-dev` also works without Docker.
- **Postgres:** a Neon project or branch for codewarden (M4); docker-compose works locally once Docker is running.
- **Docker Desktop** 4.98.0 is installed; open it once and accept its terms. Needed for the M6 sandbox tests.
- **Scanners for local dev (M1):** `go install` gitleaks v8.30.1 and OSV-Scanner v2.7.0; Semgrep 1.184.0 via pip, WSL or Docker.

## Last verified commands (2026-11-23, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm ci` then `npm run check`: pass in CI (locally: targeted typecheck, lint, Prettier and all 54 tests).
- `npx --yes vercel@65.12.1 deploy --prod --yes` from the repo root: READY, aliased to the production URL.
