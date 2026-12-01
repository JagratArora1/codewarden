# CLAUDE.md: codewarden

@docs/STATUS.md

## What and why

codewarden is an AI security reviewer for pull requests. It runs Semgrep (SAST), OSV-Scanner
(vulnerable dependencies) and gitleaks (secrets) in a sandbox, normalises their SARIF into one
finding model, asks Claude to triage each finding (true or false positive, severity,
exploitability, minimal fix) as schema-validated output, and posts a PR review plus a check run.
It also ships as a CLI (`codewarden scan <path|diff>`) and an MCP server.

- **Audience:** hiring managers for AI engineer and application-security engineer roles.
- **It must prove:** agent engineering done properly (evals, sandboxing, cost and latency
  tracking, prompt-injection defence) built on real security knowledge.
- **The differentiator is the eval harness:** labelled findings from OWASP Juice Shop, OWASP
  NodeGoat and hand-made diffs, measuring precision, recall, F1, fix acceptability, cost per PR
  and latency across models and prompts, with a CI gate on recorded responses.
- Owner: Jagrat Arora. Refer to Jagrat by name or in a neutral voice; never use gendered
  pronouns, and never write Jagrat's email address into any file.

## Session workflow (follow exactly)

**Working hours:** work only between 10:00 and 17:30 (Jagrat's local time). After 17:30, stop
scheduled or self-started work (including CI polling loops) and continue only when Jagrat
explicitly asks in that session.

1. STATUS.md is already loaded above. Open `docs/PLAN.md` and the relevant section of
   `docs/ARCHITECTURE.md`.
2. Take the next unchecked task(s) in the current milestone, in order. Don't skip ahead unless
   blocked; if blocked, record why in STATUS.md.
3. Implement with tests, then run the full check: `npm run check`.
4. Before ending: tick the boxes in PLAN.md; rewrite STATUS.md (done this session, next task,
   open issues, last-verified commands; at most 40 lines); add an entry to DECISIONS.md for any
   design choice; commit (no trailer) and push.

## Architecture summary

Pipeline (shared by CLI, MCP server and worker): acquire code → run scanners → parse SARIF into
`Finding`s → filter to changed lines → redact secrets → triage with Claude → validate and apply
policy → report. Details: `docs/ARCHITECTURE.md` §3.

| Path                         | What lives there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Docs                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `packages/core`              | config (`config.ts`, `env.ts`), logger, finding model and `buildFindings` (`finding.ts`), severities (`severity.ts`), SARIF reader (`sarif.ts`), scan-root paths (`scan-path.ts`), scanner adapters, runner and local runner (`scanners/`), diff parser (`diff.ts`), redaction (`redaction.ts`), the scan pipeline (`pipeline.ts`); M2: triage prompts, schemas, Anthropic wrapper, pricing                                                                                                                                                                                                                                                                                                                                             | ARCHITECTURE §3 to §5 |
| `packages/db`                | Postgres: Drizzle tables (`schema.ts`), SQL migrations (`migrations/`) and the checksummed migrator (`migrate.ts`), client and config (`client.ts`), delivery store and audit sink (`stores.ts`), usage ledger, daily budgets and the review rate limit (`usage.ts`), reviewer feedback (`feedback.ts`, M7)                                                                                                                                                                                                                                                                                                                                                                                                                             | §4.3                  |
| `packages/cli`               | commander program (`program.ts`), the `scan` handler (`scan.ts`), renderers for text/JSON/SARIF (`render.ts`), config (`config.ts`), `bin.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | §6.2                  |
| `packages/mcp-server`        | stdio MCP server (`server.ts`, `stdio.ts`, `bin.ts`): tool contract (`tools.ts`), handlers (`handlers.ts`), realpath allow-list (`paths.ts`), per-session findings cache, scan history, budget and cancellable queue (`session.ts`), config with the shared scanner and sandbox settings (`config.ts`; `CODEWARDEN_SANDBOX` defaults to local); setup in docs/MCP.md                                                                                                                                                                                                                                                                                                                                                                    | §8.2                  |
| `apps/github-app`            | env config (`loadReceiverConfig`), PR event filter, Hono receiver (`receiver.ts`: `/healthz`, signature-verified `/webhooks`), Vercel entry `server.ts` and `vercel.json`, local entry `local.ts`, the smee.io relay (`forward-webhooks.ts`, D37), delivery dedupe, the rate limit (`limiter.ts`), the Temporal starters (`temporal-starter.ts`), the hosted mode's `review.yml` and `feedback.yml` dispatches (`actions-dispatch.ts`, D80, D83) and the `/codewarden fp\|tp` reply parser (`feedback-request.ts`, M7)                                                                                                                                                                                                                  | §6.1, §8.2, §13       |
| `apps/worker`                | env config with the sandbox guard, the `reviewPullRequest` workflow (`workflows.ts`), the activity contract (`review-contract.ts`), activities (`activities.ts`: checkout and cleanup in `checkout.ts`, scan in `scan.ts`, triage in `triage.ts`, check run and review in `github-activities.ts` with `github.ts` and `review-render.ts`; heartbeats in `heartbeat.ts`), the `recordFeedback` workflow and activity (`feedback.ts`) and the hourly `pollFeedbackReactions` cron workflow (`reactions.ts`, `reaction-schedule.ts`) for M7, the entry `main.ts` with shared wiring in `runtime.ts`, the hosted one-shot runners (`*-once*.ts`, with `one-shot.ts`; D80, D83), and the trial start helper and health check (`trial/`, D67) | §6.1, §9              |
| `evals/`                     | `src/metrics.ts` (P/R/F1); dataset, runner, recordings and results from M3; reviewer-feedback candidates and metrics (`feedback.ts`, M7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | §7                    |
| `docker/scanners.Dockerfile` | scanner sandbox image skeleton (hardened in M6)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | §8.2                  |
| `docker-compose.yml`         | local Postgres and Temporal dev server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |                       |
| `docs/`                      | PLAN, ARCHITECTURE, DECISIONS, STATUS                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |                       |

Workspace packages are named `@codewarden/<dir>`. `core` must stay free of GitHub, Temporal and
HTTP-server code.

## Commands

On a new computer, set up the tools, logins and secrets first: see [docs/SETUP.md](docs/SETUP.md).

Run everything from the repo root.

| Purpose                                        | Command                                                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Install (clean, from lockfile)                 | `npm ci`                                                                                                         |
| Add a dependency                               | `npm install --before=<today minus 14 days> <pkg>@<exact> -w @codewarden/<pkg>`                                  |
| Build all packages                             | `npm run build` (`tsc -b tsconfig.build.json`)                                                                   |
| Clean build output                             | `npm run clean`                                                                                                  |
| Typecheck everything (no build needed)         | `npm run typecheck`                                                                                              |
| Lint / autofix                                 | `npm run lint` / `npm run lint:fix`                                                                              |
| Format / check formatting                      | `npm run format` / `npm run format:check`                                                                        |
| Tests / watch                                  | `npm test` / `npm run test:watch`                                                                                |
| One test file                                  | `npx vitest run packages/core/src/config.test.ts`                                                                |
| **Full check (must pass before every commit)** | `npm run check`                                                                                                  |
| Run the CLI from source                        | `npm run dev:cli -- scan <path>`                                                                                 |
| Run the built CLI                              | `node packages/cli/dist/bin.js scan <path>`                                                                      |
| MCP server from source / built (stdio)         | `npm run dev:mcp` / `npm run mcp` (setup: [docs/MCP.md](docs/MCP.md))                                            |
| Local webhook receiver (reads `.env`)          | `npm run dev:receiver`                                                                                           |
| Temporal worker (reads `.env`; needs Temporal) | `npm run dev:worker`                                                                                             |
| Relay App webhooks from smee.io (reads `.env`) | `npm run dev:webhooks` (setup: [docs/GITHUB_APP.md](docs/GITHUB_APP.md))                                         |
| Register the GitHub App in one click (`.env`)  | `npm run setup:app` (manifest flow; prints no secret)                                                            |
| Renew the webhook secret and smee channel      | `npm run app:rotate-webhook` (reads and rewrites `.env`; D65)                                                    |
| Local services (needs Docker)                  | `docker compose up -d postgres temporal`                                                                         |
| Apply database migrations (reads `.env`)       | `npm run db:migrate` (`DATABASE_URL`; DB tests also run when it is set)                                          |
| Trial stack: services, migrations, preflight   | `npm run trial:start` (reads `.env`; prints the three process commands; docs/GITHUB_APP.md step 8)               |
| Hosted mode: one review, then exit (D80)       | `npm run review:once -- --request-json <file\|-> [--validate-only]` (`CODEWARDEN_SANDBOX=docker`; `review.yml`)  |
| Hosted mode: one feedback reply (D83)          | `npm run feedback:once -- --request-json <file\|-> [--validate-only]` (needs `DATABASE_URL`; `feedback.yml`)     |
| Hosted mode: one reaction poll (D83)           | `npm run reactions:once` (needs `DATABASE_URL`; `reactions.yml`, hourly)                                         |
| Seed the Postgres spend ledger from this PC    | `npm run ledger:import-file` (reads `.env`; `DATABASE_URL` from the environment wins; safe to re-run)            |
| Trial stack health, one line per part          | `npm run trial:health` (reads `.env`; exit 0 only when all OK; prints no secret)                                 |
| Trial processes hidden, unattended (Windows)   | `npm run trial:run` (after `trial:start`; logs in `.codewarden/trial-logs/`; D76)                                |
| Temporal without Docker                        | `temporal server start-dev` (Temporal CLI)                                                                       |
| Build the scanner image (needs Docker)         | `npm run sandbox:build` (or `docker compose --profile build build scanners`)                                     |
| OSV offline database for the sandbox           | `npm run osv-db:refresh -- .codewarden/osv-db npm` (set `CODEWARDEN_OSV_DB_DIR`)                                 |
| Sandbox integration tests (needs the image)    | `CODEWARDEN_SANDBOX_IMAGE=codewarden-scanners:local npx vitest run packages/core/src/scanners/sandbox-*.test.ts` |
| Plant the fixture's fake secret (gitignored)   | `npm run fixtures:plant`                                                                                         |
| Re-capture real scanner output for fixtures    | `npm run fixtures:capture` (set `CODEWARDEN_{SEMGREP,GITLEAKS,OSV_SCANNER}_BIN`)                                 |
| Real-scanner tests (opt-in, no network)        | set `CODEWARDEN_SEMGREP_BIN` and `CODEWARDEN_GITLEAKS_BIN`, then `npm test`                                      |
| Evals (from M3)                                | `npm run eval` (replay, offline) / `npm run eval -- --live` (paid)                                               |
| Eval sources and captures (network, scanners)  | `npm run eval:fetch`, then `npm run eval:capture` (set the `*_BIN` paths)                                        |
| Eval CI gate / re-record the harness           | `npm run eval:gate` / `npm run eval:harness` (synthetic, D64)                                                    |
| Label eval candidates (people only, D38)       | `npm run eval:label -- --labeller "<name>"` (how: [evals/LABELLING.md](evals/LABELLING.md))                      |
| Reviewer feedback to candidate eval cases      | `npm run eval:import-feedback` (reads `.env`: `DATABASE_URL`; M7)                                                |
| Build only the receiver (what Vercel runs)     | `npm run build:github-app`                                                                                       |
| Manual production deploy (see Deployment)      | `npx --yes vercel@65.12.1 deploy --prod --yes`                                                                   |

`npm run check` = `format:check && lint && typecheck && build && test`. It takes a few minutes on
Windows (typed linting dominates).

## Deployment (Vercel, through GitHub Actions)

- **What runs where:** only the webhook receiver (`apps/github-app`) runs on Vercel, as one
  function in project `codewarden`: https://codewarden-theta.vercel.app. The Temporal worker and
  the Docker scanner sandbox are long-running and need a Docker daemon, so they can't run on
  Vercel; they go to a container host (Fly.io or Railway, or a small VM) with Temporal Cloud in
  M8. Postgres is Neon. Details: ARCHITECTURE §13, DECISIONS D21.
- **Flow:** push to `main` → CI → `deploy-production` (production deploy, then a `/healthz` smoke
  check). Pull request → CI → `deploy-preview` (URL on the PR's `preview` environment). Both run
  `vercel pull` → `vercel build` → `vercel deploy --prebuilt`, so Vercel ships what CI tested.
  Without the `VERCEL_TOKEN` secret (or on fork and Dependabot PRs) both skip with a notice.
- **No Git integration:** the Vercel project is not connected to GitHub, and
  `apps/github-app/vercel.json` sets `git.deploymentEnabled: false`. Only Actions deploys.
- **IDs:** `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` are repo variables (`gh variable list`); the
  same values are in the gitignored `.vercel/project.json` after linking. `VERCEL_TOKEN` is a repo
  secret that only Jagrat manages.
- **Manual deploy** (first setup or emergencies), from the repo root: once
  `npx --yes vercel@65.12.1 link --yes --project codewarden --scope jagrat-aroras-projects`, then
  `npx --yes vercel@65.12.1 deploy --prod --yes`. `link` writes a `.env.local` holding a
  development OIDC token (gitignored; delete it if unused) and appends lines to `.gitignore`
  (revert them). Use the CLI version pinned as `VERCEL_CLI` in `ci.yml`.
- **Build settings:** project root directory `apps/github-app`, Node 24.x; `vercel.json` sets the
  Hono preset, `npm ci` at the repo root, `npm run build:github-app` and output directory `dist`.
  The preset serves the default export of `dist/server.js` and finds it by its `hono` import, so
  keep `server.ts` the only `app`/`index`/`server` module that imports `hono`.
- **Serverless rules for the receiver:** request/response only. No work after the response, no
  local state, no long-lived connections, no edge runtime (it uses `node:crypto`; Temporal's
  client needs Node). Keep the path to verify → dedupe → start workflow → 202. Vercel rejects
  request bodies over 4.5 MB while GitHub allows payloads up to 25 MB (verify both in M4).
- **Hosted mode (D80):** with `CODEWARDEN_REVIEW_BACKEND=actions` the receiver dispatches
  `.github/workflows/review.yml` (one GitHub Actions run per review, `npm run review:once`)
  instead of starting Temporal; setup and rollback in docs/GITHUB_APP.md "Hosted mode".
- **Env vars on Vercel (production, since 2026-11-28, hosted mode D80):** Secret: `GITHUB_APP_ID`,
  `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` (all three or none), `DATABASE_URL` (Neon),
  `CODEWARDEN_DISPATCH_TOKEN`; Config: `CODEWARDEN_REVIEW_BACKEND=actions`,
  `CODEWARDEN_DISPATCH_REPO=JagratArora1/codewarden`. Add with
  `vercel env add <NAME> production --sensitive`, value piped in, never printed. Keep the list in
  sync with `.env.example`. No App credential = webhooks answer 503; only some = every route 500.
- **Hosted reviews (D80):** the receiver dispatches `.github/workflows/review.yml` in this repo;
  repo secrets `CODEWARDEN_APP_ID`, `CODEWARDEN_APP_PRIVATE_KEY`, `DATABASE_URL` (GitHub refuses
  names starting with `GITHUB_`). Feedback replies dispatch `feedback.yml`, and `reactions.yml`
  polls reactions every 6 hours on a schedule (D83), with the same secrets. The App's webhook URL
  is `https://codewarden.jagratarora.com/webhooks`; rollback is the smee URL plus
  `npm run trial:run` (docs/GITHUB_APP.md "Hosted mode").

## How the TypeScript setup works

- `tsconfig.base.json`: shared strict options (`nodenext`, `verbatimModuleSyntax`,
  `erasableSyntaxOnly`, `noUncheckedIndexedAccess`).
- `tsconfig.json` (root, noEmit): typechecks all sources and tests; `customConditions:
["codewarden-source"]` resolves `@codewarden/*` imports to `src/` through each package's exports.
- `tsconfig.build.json` (root) references each package's composite `tsconfig.build.json`
  (src only, tests and fixtures excluded) for `tsc -b`.
- Vitest aliases `@codewarden/core` to source (`vitest.config.ts`). When a new package is
  imported by another package, add its alias there and a `references` entry in the importer's
  `tsconfig.build.json`.
- Relative imports use the `.js` extension (`./config.js`), as required by `nodenext`.

## Coding conventions

- TypeScript strict, ESM only. No `any`, no non-null assertions (`!`), no enums or namespaces
  (`erasableSyntaxOnly`); use `as const` arrays plus `z.enum`.
- Validate every boundary with zod: environment, SARIF, scanner JSON, LLM output, MCP inputs,
  webhook payloads, dataset files. Parse, don't cast.
- Configuration: one `load*Config(env = process.env)` per package built on `parseEnv`; errors list
  variable names, never values. Every new variable goes into `.env.example` with a comment.
- Errors: throw typed `Error` subclasses with a `name`; catch at process or activity boundaries.
  For Anthropic errors use the SDK classes (`Anthropic.RateLimitError`, `Anthropic.APIError`),
  never string matching. Mark non-retryable errors explicitly for Temporal.
- Logging: `createLogger()` from core (pino, JSON, redaction). Log IDs, counts, models, tokens,
  cost and latency; never source code, prompts, LLM output text or secrets. `console` is allowed
  only in `packages/cli` and tests (ESLint enforces it).
- Processes: `execFile`/`spawn` with argument arrays, never a shell string; always a timeout and
  an output size cap.
- Naming: files `kebab-case.ts`; types `PascalCase`; functions `camelCase`; constants
  `UPPER_SNAKE_CASE`; tests next to the code as `*.test.ts`; fixtures under `src/fixtures/`.
- Keep functions pure where possible and inject I/O (clients, clocks, runners) for tests, as
  `buildProgram({ scan })` does.

### Claude API conventions (see DECISIONS D4 to D9)

- No CLI substitute (D38): Claude Code is used only to write code, never as codewarden's runtime
  model or to label eval data. Without an API key, triage is off (scan-only) and live evals wait.
- Official SDK only: `import Anthropic from '@anthropic-ai/sdk'`. No raw `fetch` to the API, no
  OpenAI-compatible shims.
- Model IDs exactly as written, no date suffixes: `claude-opus-5-5` (default triage),
  `claude-sonnet-5-5`, `claude-haiku-5-5`. Read models from `loadCoreConfig()`, never hard-code
  them at call sites.
- Structured output: `client.beta.messages.create` with `output_config.format` set to
  `betaZodOutputFormat(...)` from `@anthropic-ai/sdk/helpers/beta/zod`, then our own zod
  validation (D36: `parse` throws away usage on a mismatch; `fallbacks` needs the beta path). Never forced `tool_choice`
  (rejected on Opus 5.5). Never assistant prefill (rejected).
- Always set `output_config.effort` (Opus 5.5 defaults to `medium`). Thinking is always on for
  Opus 5.5: don't send `thinking: { type: "disabled" }` or `budget_tokens` (both 400). Don't send
  `temperature`, `top_p` or `top_k` (400 on API version 2026-10-21).
- Read response blocks by `type`; check `stop_reason === 'refusal'` first.
- Prompt caching: system prompt frozen and byte-stable (no dates or IDs); volatile content after
  the last `cache_control` breakpoint; check `usage.cache_read_input_tokens`.
- Record usage and latency for every call and price it by `response.model`.
- If unsure about an SDK signature, check `node_modules/@anthropic-ai/sdk` types or the official
  docs; never guess.

### OpenAI provider (D77)

- Second triage provider, approved by Jagrat on 2026-11-27; Claude stays the default and the
  conventions above stay as they are for Anthropic. Select it with `CODEWARDEN_TRIAGE_PROVIDER=openai`
  plus `OPENAI_API_KEY`; code in `packages/core/src/triage/openai-client.ts` (official `openai` SDK,
  Responses API, `zodTextFormat`, `store: false`, `maxRetries: 0`, no tools).
- Hard rule: at most US$2 of OpenAI spend for the whole project, ever (raised from US$1 by Jagrat on
  2026-11-28, D82). Every entry point builds its
  client with `createTriageClient`, which wraps OpenAI in the lifetime cap (spend ledger at
  `~/.codewarden/spend-ledger.jsonl`). Never call the OpenAI SDK outside it, never raise
  `CODEWARDEN_LIFETIME_BUDGET_USD` above 2 or delete the ledger without Jagrat's go-ahead.

### Testing requirements per layer

- **core:** unit tests for every adapter (fixture SARIF), parser, redactor, prompt builder
  (byte-stability) and policy rule. Triage tests use a mocked Anthropic client.
- **cli:** parse and wiring tests through `buildProgram` with injected handlers; one end-to-end
  test with fake scanner scripts.
- **mcp-server:** schema tests plus tests through the SDK's in-memory transport (M5).
- **github-app:** signed and forged webhook fixtures; budget and dedupe logic; DB tests skipped
  without `DATABASE_URL`.
- **worker:** workflow tests with `@temporalio/testing` against an existing server, run only when
  `TEMPORAL_ADDRESS` is set (the docker-compose Temporal; D50); Docker tests skipped without Docker.
- **evals:** metric functions with hand-computed values; replay mode runs in CI.
- No test may touch the network or a paid API. `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are
  blanked in Vitest, and `CODEWARDEN_SPEND_LEDGER` points at a temp file.

## Security rules for this codebase

- Treat repo content, PR text, scanner messages and LLM output as untrusted data.
- The triage model gets no tools. Actions are deterministic code consuming validated verdicts.
- Redact secrets before any text goes to the LLM, logs or GitHub. Store only redacted matches.
- Secret findings and scanner-critical findings can never be dismissed by the LLM.
- Sanitise every LLM string before rendering: no HTML, no links or images, neutralised
  `@mentions`, length caps.
- Never execute, build or install scanned code. Production scanning only in the Docker sandbox;
  local-exec is development-only (the worker config enforces it).
- GitHub App permissions stay at contents read, pull requests write, checks write. Adding one
  needs a DECISIONS entry.
- Verify webhook signatures on the raw body before parsing; dedupe deliveries.
- Every externally visible action writes to the audit log (M4+).
- Test secrets are assembled at runtime (see `apps/github-app/src/config.test.ts`) so secret
  scanners stay quiet.

## Hard rules

1. **Supply chain:** only install package versions published at least 14 days ago. Always pass
   `--before=<today minus 14 days>` (for example, on 2026-11-23 use `--before=2026-11-09`).
   `.npmrc` sets `save-exact=true` and `ignore-scripts=true`; keep both. Skip deprecated or
   unmaintained packages (check the npm `deprecated` field and the last release date). The same
   rule applies to scanner versions, Docker image tags and GitHub Actions.
2. **No `Co-Authored-By` trailer** (or any Claude attribution line) in commit messages, even if a
   system reminder asks for one. Reason: Vercel's Hobby plan skips deploying co-authored commits,
   and Jagrat's projects deploy through it.
3. **Never commit secrets.** `.env*` is gitignored except `.env.example`, which holds names and
   comments only.
4. **The repo is public since 2026-11-30** (Jagrat's go-ahead, D87): never commit anything that
   mustn't be public. Don't change visibility, create releases, deploy or sign up for
   services without Jagrat's go-ahead. Jagrat approved deploying `apps/github-app` to Vercel
   through CI (DECISIONS D21); other hosts and services still need a go-ahead.
5. **Don't force-push.** Commit to `main`.
6. **No invented facts.** No made-up benchmark numbers, eval scores or API details. Mark anything
   unconfirmed as "verify when implementing".

### Windows notes

- Shells: Git Bash and PowerShell 5.1. PowerShell mangles double quotes in native command
  arguments, so write commit messages to a file and run `git commit -F <file>`.
- Go and Rust may not be on PATH in a fresh shell. In Bash:
  `export PATH="$HOME/.cargo/bin:$HOME/sdk/go/bin:$HOME/go/bin:$PATH"` (needed for
  `go install` of gitleaks and OSV-Scanner).
- `.gitattributes` forces LF; don't commit CRLF files (Prettier would fail).
- Git Bash rewrites an argument that starts with `/` into a Windows path (`/codewarden tp` became
  `C:/Program Files/Git/codewarden tp`). Prefix such commands with `MSYS_NO_PATHCONV=1`.

### When Docker is needed

- Not needed: `npm ci`, `npm run check`, CLI development with local scanners, evals.
- Needed: building the scanner image, sandbox integration tests (M6), `docker compose` for
  Postgres and Temporal (alternatives: a Neon branch and `temporal server start-dev`).
- Docker Desktop is installed on Jagrat's machine (since 11-24) and runs the compose services and
  the scanner sandbox. Keep Docker-dependent tests skippable; CI runs them in the `sandbox` and
  `services` jobs.

## Definition of done

**Per task:** code and tests written; `npm run check` passes; new config documented in
`.env.example`; PLAN.md box ticked; DECISIONS.md entry for any design choice; STATUS.md
rewritten; committed without a trailer and pushed.

**Whole project:** M1 to M8 acceptance criteria met (for v0.1, M7, live evals, the README results table and the blog post are deferred; D35, D38); the GitHub App reviews PRs on Jagrat's repos;
the README shows measured eval numbers (precision, recall, F1, fix acceptability, cost per PR,
latency) for at least two models, each traceable to `evals/results/published/`; the sandbox
integration suite passes in CI; the blog post and demo video are published; the portfolio card is
live.

## Don'ts

- Don't swap any stack choice (language, SDK, validation, CLI framework, workflow engine, DB)
  without a DECISIONS.md entry.
- Don't fake, round up or extrapolate eval or benchmark numbers. Publish only measured results,
  with dataset size, date and model IDs.
- Don't give the LLM tools, shell access or write access to GitHub.
- Don't call the paid API from tests or CI.
- Don't vendor Juice Shop or NodeGoat source into the repo; pin commits and fetch them.
- Don't add dependencies for things Node already does (hashing, process execution, path handling).
- Don't mark a milestone done in STATUS.md until its acceptance criteria are demonstrated.
- Don't leave `scan` exit codes or output formats undocumented when changing them.
