# Status

**Current milestone:** M1 (scanner adapters, SARIF, finding model, CLI `scan`). M0 is complete.

## Last session (2026-11-23): M0 setup

- Built the npm-workspaces monorepo (core, cli, mcp-server, github-app, worker, evals) on Node 24 with TypeScript 6.0.3 strict, ESLint 10 typed linting, Prettier, Vitest 5 and CI.
- Installed the M1 and M2 dependencies: `@anthropic-ai/sdk@1.6.0`, `zod@4.6.7`, `@types/sarif@2.1.7`, `commander@15.1.0`, `pino@10.4.0`.
- Smoke tests: 33 tests across 7 files (config loaders, logger redaction, CLI parsing, MCP tool schemas and path allow-list, webhook event filter, sandbox config guard, P/R/F1 metrics).
- Wrote the planning docs and the scanner Dockerfile and docker-compose skeletons (not built: Docker is not installed).

## Next task

PLAN.md task **1.1**: the finding model in `packages/core/src/finding.ts` (zod schema, types, stable fingerprint, severity mapping) with tests.

## Open issues and blockers

- **CI workflow not on GitHub yet.** The `gh` token lacks the `workflow` scope, so GitHub refused `.github/workflows/ci.yml`. It sits in an unpushed local commit ("Add CI workflow") in `C:\Users\hp\Downloads\codewarden`. Once the scope is added, push it and confirm the first Actions run is green; then delete this line.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (DECISIONS D15). Remove the override when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- Semgrep may not run natively on Windows; task 1.3 may need WSL or Docker (ARCHITECTURE §12.3).
- Semgrep registry rule licensing for a hosted service is undecided (ARCHITECTURE §12.1).
- Verify in M2: `fallbacks` with `messages.parse` in SDK 1.6.0, and which JSON Schema constraints structured outputs enforce.

## Jagrat must do

- **Now:** run `gh auth refresh -h github.com -s workflow` (interactive), then `git push` from `C:\Users\hp\Downloads\codewarden`.
- **Anthropic API key** (needed from task 2.9; evals in M3 cost money, so set a spend limit in the Console). `ant auth login` also works.
- **GitHub App registration** (M4, task 4.1): permissions contents read, pull requests write, checks write.
- **Temporal:** Temporal Cloud account, or Docker for the self-hosted dev server (M4). The `temporal` CLI's `server start-dev` also works without Docker.
- **Postgres:** a Neon project or branch for codewarden (M4); docker-compose works locally once Docker is installed.
- **Install Docker Desktop** before M6 (sandbox integration tests); optional earlier for Postgres and Temporal.
- **Scanners for local dev (M1):** `go install` gitleaks v8.30.1 and OSV-Scanner v2.7.0; Semgrep 1.184.0 via pip, WSL or Docker.

## Last verified commands (2026-11-23, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm ci` then `npm run check` (format, lint, typecheck, build, 33 tests): pass.
- `npm run dev:cli -- scan .` prints the M1 placeholder and exits 2, as designed.
