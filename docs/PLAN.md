# codewarden plan

Each task is sized for one session (1 to 3 hours). Work through the current milestone in order.
Tick a box only when the code, its tests and `npm run check` are all done. Acceptance criteria
are what the milestone must demonstrably do before it is marked complete in STATUS.md.

Before installing any dependency listed under "Dependencies to install", apply the 14-day rule
(`npm install --before=<today minus 14 days>`; see CLAUDE.md) and record versions in DECISIONS.md.

## Schedule: v0.1 by 2026-12-01 (D35)

M7 is deferred past v0.1, task 8.3's dogfooding is shortened to what fits before 2026-12-01, and
the eval dataset keeps its full size. Work runs in parallel tracks, each in its own git worktree,
merged onto `main` one at a time after `npm run check` passes. Track branches don't edit
STATUS.md and write decisions under provisional headings (`## D-M6-1.`), renumbered on merge.

| Date      | Code                                                                                                     | Jagrat                                                                                                     |
| --------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Tue 11-24 | M2 2.2 to 2.8; tracks start: M3 3.1, 3.2, 3.3 (scan only), 3.4; M4 4.1 to 4.5 (4.1 first); M6 6.1 to 6.5 | Open Docker Desktop and accept its terms (done)                                                            |
| Wed 11-25 | Merge tracks; M3 3.5, 3.6 (mocked client); M4 4.6 to 4.8; M5                                             | Register the GitHub App (4.1 guide)                                                                        |
| Thu 11-26 | 3.7 (deterministic checks); 3.10 harness gate; 4.9 local end-to-end; M6 CI job green                     | (none)                                                                                                     |
| Fri 11-27 | 6.6 threat-model review; README update                                                                   | (none)                                                                                                     |
| Sat 11-28 | 8.2 worker and local receiver on Jagrat's PC (needs M6's runner); 8.3 starts                             | Install the App on meetai and ai-saas-platform; keep the PC on with Docker running to 12-01; open real PRs |
| Sun 11-29 | 8.8 `SECURITY.md` and changelog                                                                          | Keep using it on real PRs                                                                                  |
| Tue 12-01 | 8.6 portfolio card; README demo link                                                                     | Record the demo video (8.7)                                                                                |

If a human step slips (accounts, label review, hosting approval), the date slips with it; STATUS.md
says which.

**No API key; Claude for coding only (D37, D38).** The worker, sandbox, Postgres and Temporal run
on Jagrat's PC during the trial, with webhooks relayed by smee.io, and reviews are scan-only until
an API key exists. Live eval runs, labelling, the README results table and the blog post wait for a
key. Neon, Temporal Cloud, a cloud host and `VERCEL_TOKEN` aren't needed for v0.1.

---

## M0: Setup ✅

**Goal:** a monorepo any session can build on, with every check green from a fresh clone.

- [x] npm workspaces: `packages/core`, `packages/cli`, `packages/mcp-server`, `apps/github-app`, `apps/worker`, `evals`
- [x] TypeScript 6 strict; project-reference build; source-condition typecheck; Vitest alias
- [x] ESLint 10 flat config with typed `strictTypeChecked` rules; Prettier; `.editorconfig`; `.gitattributes`
- [x] Smoke tests per package (config loaders, logger redaction, CLI parsing, MCP tool schemas and path allow-list, webhook event filter, sandbox config, P/R/F1 metrics)
- [x] CI workflow running the full check on Node 24
- [x] `docker/scanners.Dockerfile` skeleton and `docker-compose.yml` (Postgres, Temporal dev server)
- [x] M1 and M2 dependencies installed: `@anthropic-ai/sdk`, `zod`, `@types/sarif`, `commander`, `pino`
- [x] README, CLAUDE.md, PLAN, ARCHITECTURE, DECISIONS, STATUS, `.env.example`, LICENSE

**Acceptance:** `npm ci && npm run check` passes in a fresh clone and in CI. ✅

---

## M1: Scanner adapters, SARIF, finding model, CLI `scan` ✅

**Goal:** `codewarden scan <path|diff> --no-triage` prints normalised findings from Semgrep,
gitleaks and OSV-Scanner, and every adapter is unit-tested from fixture SARIF (no scanner install
needed for tests).

- [x] 1.1 Finding model in `core/src/finding.ts`: zod schema and types (ARCHITECTURE §4.1), stable fingerprint, severity mapping table. Tests. (Severity table in `core/src/severity.ts`; D22, D23.)
- [x] 1.2 SARIF reader: zod schema for the SARIF 2.1.0 subset we read, typed against `@types/sarif`; malformed results are skipped and counted, never crash the run. Tests with valid and malformed SARIF. (`core/src/sarif.ts`; D24.)
- [x] 1.3 Fixture project and fixture SARIF: a tiny deliberately vulnerable project in `packages/core/src/fixtures/vulnerable-app/` (SQL injection, command injection, a planted fake secret assembled to look real only on disk, a vulnerable dependency pin). Install gitleaks v8.30.1 and OSV-Scanner v2.7.0 with `go install`, and Semgrep 1.184.0 if it runs on Windows (otherwise WSL or Docker, or hand-author the Semgrep SARIF and say so). Commit the real SARIF outputs and the exact commands used. (Done: Semgrep ran natively on Windows; `npm run fixtures:plant`, `npm run fixtures:capture`; D25.)
- [x] 1.4 Semgrep adapter: argument builder (`--sarif`, `--metrics=off`, vendored config path; verify flags for 1.184.0) and SARIF → Finding mapping including CWE and OWASP tags. Tests. (`core/src/scanners/semgrep.ts`; D26.)
- [x] 1.5 gitleaks adapter: argument builder (verify `dir` vs `detect` and `--redact` for v8.30.1), mapping to secret findings that keep only a redacted match and a fingerprint. Tests prove the raw fixture secret never appears in a Finding. (`core/src/scanners/gitleaks.ts`; D27.)
- [x] 1.6 OSV-Scanner adapter: choose SARIF or JSON output (JSON carries fixed versions; record the choice in DECISIONS), mapping to dependency findings. Tests. (JSON chosen; `core/src/scanners/osv-scanner.ts`; D28.)
- [x] 1.7 `ScannerRunner` interface and the local-exec runner: `execFile` without a shell, timeout, output byte cap, minimal environment. Tests using a fake scanner script. (`core/src/scanners/runner.ts`, `local-runner.ts`; D29.)
- [x] 1.8 Unified diff parser (DECISIONS D16): changed files and added-line ranges; renames, deletions, binary files, CRLF, `\ No newline at end of file`. `inDiff` filtering. Tests. (`core/src/diff.ts`; D30.)
- [x] 1.9 Secret redaction module (ARCHITECTURE §8.4): gitleaks matches plus generic detectors; idempotent. Tests with runtime-assembled fake secrets. (`core/src/redaction.ts`; D31.)
- [x] 1.10 CLI `scan`: wire runner, adapters, diff filter and redaction; `--format text|json|sarif`; `--fail-on <severity>`; exit codes 0 (clean), 1 (findings at or above threshold), 2 (error). End-to-end test with fake scanners. (`core/src/pipeline.ts`, `packages/cli/src/scan.ts`; D32.)

**Acceptance**

- `npm run check` green; each adapter has fixture-SARIF tests.
- With the scanners installed, `npm run dev:cli -- scan packages/core/src/fixtures/vulnerable-app --no-triage` lists findings from all three tools, and `--format sarif` output validates against the SARIF zod schema.
- A test proves the planted secret appears in no output format.

Demonstrated 2026-11-24 ✅: `npm run check` green (386 tests); with Semgrep 1.184.0, gitleaks 8.30.1 and
OSV-Scanner 2.7.0, `scan packages/core/src/fixtures/vulnerable-app --no-triage` listed 9 findings
from all three tools, `--format sarif` validated against `SarifLogSchema`, and the planted token
appeared in no output (`packages/cli/src/scan.test.ts` proves it for every format).

**Dependencies to install:** none expected (Node built-ins cover process execution and hashing).

---

## M2: Claude triage with structured output, prompt caching and cost tracking

**Goal:** every finding gets a schema-valid verdict, with cost, cache use and latency recorded.

- [x] 2.1 Triage schema (ARCHITECTURE §4.2) and the post-validation policy (patch scope, undismissable findings). Tests. (`core/src/triage/verdict.ts`; D33.)
- [x] 2.2 Prompt builder: frozen system prompt (role, rubric, severity definitions, injection policy, worked examples; at least 512 tokens so it caches on Opus 5.5), untrusted-data envelopes, code window extraction, `PROMPT_VERSION` hash. Tests: byte-stability and envelope escaping. (`core/src/triage/prompt.ts`; D34.)
- [x] 2.3 Anthropic client wrapper: `client.messages.parse` with `zodOutputFormat`, explicit `output_config.effort`, `max_tokens`, two `cache_control` breakpoints, refusal handling, `fallbacks: "default"` (verify the SDK 1.6.0 call path), typed error mapping (`Anthropic.RateLimitError` etc.). Tests with a mocked client; no network. (`core/src/triage/client.ts`; beta `create` instead of `parse`, D36.)
- [x] 2.4 Pricing and cost tracker: dated per-model rate table (re-check live pricing), usage → USD including cache reads and writes, batch discount, Haiku 5.5 long-prompt tier, attribution to the served model. Per-PR budget guard. Tests. (`core/src/pricing.ts`, rates checked live 2026-11-24; D39.)
- [x] 2.5 Latency and usage logging through `createLogger`: model, tokens, cache hit ratio, cost, latency, finding ID. Never prompt or code content. Test that a log line contains no snippet text. (`core/src/triage/orchestrator.ts`, D41.)
- [x] 2.6 Triage orchestrator: concurrency limit, per-finding isolation, `maxFindingsPerPr`, budget stop, `needs_human` on refusal or validation failure. Tests. (`core/src/triage/orchestrator.ts`, D41.)
- [x] 2.7 Output sanitiser for any LLM text that reaches users: escape HTML and Markdown, strip links and images, neutralise `@mentions` and `#refs`, cap lengths. Tests with hostile strings. (`core/src/sanitise.ts`, D45.)
- [x] 2.8 CLI: triage on by default when credentials are present; `--model`, `--effort`; a cost and latency summary line. Tests with the mocked client. (`packages/cli/src/scan.ts`, D46.)
- 2.3b (cancelled, D38) Development-only Claude Code CLI backend: Claude is used only for coding, never as codewarden's runtime model.
- [x] 2.9 Manual live run on the fixture project. Needs an API key; deferred past v0.1 (D38). Record observed cost, latency and cache hits in STATUS.md, not in the README yet. (Done 2026-11-28 with OpenAI, D77: the fixture project, 9 calls, US$0.0063, p50 9.7 s, 55% cache hits; Claude still waits for a key.)

**Acceptance**

- All triage tests run offline.
- A live run returns schema-valid verdicts for every fixture finding and logs cost and latency;
  `cache_read_input_tokens > 0` from the second finding onward.
- Hostile-string tests show no unsanitised LLM text reaches any output.

**Dependencies to install:** none expected (`@anthropic-ai/sdk` and `zod` are already installed).

---

## M3: Eval dataset, harness and baseline numbers

**Goal:** reproducible measurement of triage quality, cost and latency, with a baseline in the README.

- [x] 3.1 Eval case schema (ARCHITECTURE §4.4), loader and `npm run eval:validate`. (`evals/src/dataset.ts`, `load-dataset.ts`, `dataset-stats.ts`; D40.)
- [x] 3.2 Source pinning: `evals/dataset/sources.json` with OWASP Juice Shop and OWASP NodeGoat commit SHAs; a script that shallow-fetches them into `.codewarden/eval-sources/` (gitignored). (`evals/src/fetch-sources.ts`, `npm run eval:fetch`, D59.)
- [x] 3.3a Run the scanners on Juice Shop and label findings (TP/FP, expected severity, notes, labeller). Record the method in the dataset README section of ARCHITECTURE. v0.1 (D38): scan and write an unlabelled candidate file; Jagrat labels when convenient; Claude doesn't label. (`evals/src/capture.ts`, `npm run eval:capture`: 86 Juice Shop candidates, D59; labelling is Jagrat's.)
- [ ] 3.3b Same for NodeGoat. Target across both: at least 150 labelled findings, both classes at 30% or more; assign a fixed `test` split. Labelling deferred past v0.1 (D38). NodeGoat is captured (203 candidates, D59); its labelling waits. Labelling tool: `npm run eval:label` (D72). 2026-11-28: 153 labelled from the pinned apps with a fixed test split; the false-positive share is 23.5%, short of 30% (D78).
- [x] 3.4 Hand-made PR diffs: at least 20 cases, including at least 8 prompt-injection cases each paired with a clean twin. v0.1 part done (D60): 19 diffs including 8 injection twins, 27 captured candidates; the cases (labels) are Jagrat's. (Labelled 2026-11-28: 29 cases from 19 diffs, 11 prompt-injection twins, D78.)
- [x] 3.5 Runner: `replay` (default), `--live`, `--live --record`; recordings keyed by request hash; `npm run eval` and `npm run eval -- --live`; `--model`, `--effort`, `--prompt`, `--repeat`. (`evals/src/runner.ts`, `recordings.ts`, `eval-cli.ts`, D61; `--prompt` and `--repeat` wait for live comparison runs.)
- [x] 3.6 Metrics: extend `evals/src/metrics.ts` with per-category P/R/F1, severity accuracy, refusal rate, injection resistance, cost per finding and per PR, latency p50 and p95; JSON and Markdown reports. (`evals/src/metrics.ts`, `report.ts`, D62.)
- [x] 3.7 Fix acceptability: apply the patch to the pinned checkout and re-run the rule; compile check where applicable; LLM-judge rubric with the judge model, calibrated against 20 hand-graded fixes. v0.1 (D38): deterministic checks only; the LLM judge and its hand-graded calibration wait for an API key. (`evals/src/fix-check.ts`, D63: the deterministic checks; the judge waits.)
- [ ] 3.8 `--live --batch` via the Message Batches API (results keyed by `custom_id`; refused items re-run synchronously). Deferred past v0.1: needs an API key (D37).
- [ ] 3.9 Comparison runs: `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` × effort low/medium/high, plus a prompt variant (per-PR batched). Record the spend. Deferred past v0.1: needs an API key (D38). 2026-11-28: two OpenAI models at effort high, k = 1, compared on a 35-case common subset (D78); effort levels and a prompt variant wait for budget. Later on 2026-11-28: both models on all 59 test cases and luna at low, medium and high effort (D84); a prompt variant and Claude models remain.
- [x] 3.10 CI gate: `npm run eval` (replay) added to `npm run check` with thresholds in `evals/baseline.json`. v0.1 (D38): replay on synthetic recordings that test the harness, not a model; real thresholds come with the first live run. (`evals/src/gate.ts`, `evals/baseline.json`, `evals/fixtures/harness`, D64; runs in `npm test`.)
- [x] 3.11 README results table: real precision, recall, F1, cost per PR, latency p50/p95 for at least two models, with dataset size, split, date and model IDs. Deferred past v0.1 (D38); until then the README says the numbers need an API key. (2026-11-28: README "Results", from `evals/results/published/2026-11-28/`, D78.)

**Acceptance**

- `npm run eval` runs offline in under 60 s and is part of CI.
- `npm run eval -- --live` reproduces the published numbers within the reported range.
- The README shows measured numbers only, each traceable to a file in `evals/results/published/`.

**Dependencies to install:** probably none; add a YAML or CSV parser only if the dataset format needs one.

---

## M4: GitHub App, Temporal workflow, PR review comments and check run

**Goal:** opening or updating a PR on a repo with the App installed produces a check run and inline review comments.

**Dependencies to install:** `hono` (already installed early: 4.13.17, D21), `@hono/node-server` (local server), `@octokit/app`, `@octokit/webhooks`, `@temporalio/client`, `@temporalio/worker`, `@temporalio/workflow`, `@temporalio/activity`, `@temporalio/testing`, `drizzle-orm`, `drizzle-kit`, and a Postgres driver (`postgres` or `pg`; decide in DECISIONS).

- [x] 4.1 GitHub App registration guide in `docs/` (permissions: contents read, pull requests write, checks write; events: pull_request, installation, installation_repositories, pull_request_review_comment). Jagrat registers the App. ([docs/GITHUB_APP.md](GITHUB_APP.md): webhooks go to a smee.io channel relayed to a local receiver for the trial, D37; `installation` and `installation_repositories` arrive without subscribing, and Checks write auto-subscribes `check_run` and `check_suite`.; `npm run setup:app` registers it in one click through the manifest flow, D48.)
- [x] 4.2 Hono receiver: raw-body signature verification before parsing, delivery dedupe, `GET /healthz`, 202 fast acknowledgement. Tests with signed and forged fixtures. Done early with the Vercel deploy (D21): `GET /healthz`, raw-body signature verification with signed and forged tests, 503 until the App credentials are set. Then the rest (`apps/github-app/src/receiver.ts`, D47): delivery dedupe, the 202 acknowledgement and the audit entry for a forged signature, behind interfaces whose Postgres (4.3) and Temporal (4.4) implementations replace the interim memory store, log audit sink and 503 starter.
- [x] 4.3 Drizzle schema and migrations (ARCHITECTURE §4.3), append-only audit role. Integration tests run when `DATABASE_URL` is set and are skipped otherwise. (`packages/db`, D49: postgres.js and Drizzle, hand-written SQL migrations with a checksummed migrator because drizzle-kit depends on deprecated packages, `audit_log` append-only by triggers plus the `codewarden_app` role, Postgres delivery store and audit sink.)
- [x] 4.4 `reviewPullRequest` workflow and activity stubs with timeouts and retry policies; tests with `@temporalio/testing`. (`apps/worker/src/workflows.ts`, D50: four activity groups with their own timeouts and retries, `neutral` check run on failure, fail-fast stubs, the receiver starts reviews with `ALLOW_DUPLICATE_FAILED_ONLY`; workflow tests run against the docker-compose Temporal when `TEMPORAL_ADDRESS` is set.)
- [x] 4.5 Checkout activity: shallow fetch with the token in a header, no hooks, submodules or LFS, size limits, cleanup. (`apps/worker/src/checkout.ts`, D51; installation tokens arrive with 4.7.)
- [x] 4.6 Scan and triage activities wired to `core` (local runner until M6). (`apps/worker/src/scan.ts`, `triage.ts`, D52: dependency findings compared with a base scan, results handed over in the workspace, triage skipped without a key; the merge-base diff is left to 4.7.)
- [x] 4.7 Post-review activity: check run lifecycle, inline comments on changed lines only, idempotency markers, summary from the fast model. (`apps/worker/src/github-activities.ts`, `review-render.ts`, D53: Octokit with App auth, merge base from the compare API, check run keyed by workflow ID, one review per commit with markers counted only from the bot; the model-written summary waits for an API key.)
- [x] 4.8 Per-installation rate limit and daily budget from `usage_ledger`; audit log writes everywhere. (`apps/github-app/src/limiter.ts`, `packages/db/src/usage.ts`, D55: hourly limit counted from audit rows, daily budget from the ledger, audit rows for every GitHub action and triage run.)
- [x] 4.9 Local end-to-end with `docker compose up postgres temporal` and webhook forwarding (smee.io or `gh webhook forward`; verify) on a throwaway test repo. (2026-11-25, before 4.8, D54: smee.io relay, private `codewarden-e2e`; PR #1 got a `failure` check run and 8 inline comments in about a minute, a second push repeated none; how to run it: [docs/GITHUB_APP.md](GITHUB_APP.md) step 8.)

**Acceptance** ✅ (demonstrated 2026-11-25 on `codewarden-e2e`, D54 and D56)

- A PR on the test repo gets a check run and inline comments; a redelivered webhook creates no duplicate.
- A forged signature gets 401 and an audit row.
- Killing the worker mid-review and restarting it completes the review.

---

## M5: MCP server

**Goal:** Claude Code and Cursor can call `scan_repo`, `scan_diff` and `explain_finding`.

**Dependencies to install:** `@modelcontextprotocol/sdk` (check how its current version takes zod schemas).

- [x] 5.1 stdio server registering `TOOL_DEFINITIONS`; allowed roots from `CODEWARDEN_MCP_ALLOWED_ROOTS` with realpath symlink checks. (`server.ts`, `stdio.ts`, `paths.ts`, D66.)
- [x] 5.2 Per-session findings cache for `explain_finding`. (`session.ts`, D66.)
- [x] 5.3 Tests through the SDK's in-memory transport or client. (`server.test.ts` and five more, D66.)
- [x] 5.4 Setup docs for Claude Code and Cursor (verify the current `claude mcp add` syntax). (docs/MCP.md; the syntax checked against Claude Code 2.1.316, D66.)

**Acceptance:** from Claude Code, `scan_diff` on a local repo returns triaged findings; traversal outside the allowed roots is refused (tested). Traversal refusal is tested; triaged findings wait for an API key (D66).

---

## M6: Sandbox hardening

**Goal:** prove scanners can't reach the network, write outside `/tmp` or exceed their limits.

- [x] 6.1 Finish `docker/scanners.Dockerfile`: digests, vendored Semgrep rules (after the licence decision), OSV offline database, verified flags. (D57: the gitleaks version is stamped with its release linker flag; `npm run sandbox:build`, `npm run osv-db:refresh`.)
- [x] 6.2 Docker runner in core: the `docker run` hardening flags (ARCHITECTURE §8.2), kill on timeout, output cap. Unit tests on argument construction. (`core/src/scanners/docker-runner.ts`, `osv-database.ts`; D43.)
- [x] 6.3 Integration tests (skipped without Docker): egress attempt fails, write to `/src` fails, memory and time limits fire. (`core/src/scanners/sandbox-isolation.test.ts`, D57; pass locally against the image.)
- [x] 6.4 Hostile repo fixtures: symlink to host files, huge files, deep trees, odd file names. (`core/src/scanners/sandbox-hostile-repo.test.ts`, D57; smaller wide directory on Windows hosts.)
- [x] 6.5 CI job that builds the image and runs the integration tests on GitHub's Linux runners. (`.github/workflows/ci.yml` jobs `sandbox` and `services`, green on 2026-11-25, D57, D60.)
- [x] 6.6 Threat-model review: update ARCHITECTURE §8 and run codewarden on its own repo. (D58: §8.2 updated with three new threats; the self-scan finds only the deliberate fixtures.)

**Acceptance:** the integration suite passes in CI and demonstrates each isolation property. ✅ (2026-11-25, D60)

**Prerequisite for Jagrat:** Docker Desktop installed locally to run the integration tests outside CI.

---

## M7: Feedback loop and optional dashboard (deferred past v0.1, D35)

**Goal:** reviewer feedback on PR comments becomes labelled eval data after human confirmation.

- [x] 7.1 Reply commands (`/codewarden fp|tp <reason>`) through `pull_request_review_comment`. (D70.)
- [x] 7.2 Reaction polling workflow for codewarden comments (confirm no reaction webhook exists). (No reaction webhook exists; an hourly cron workflow polls, D70.)
- [x] 7.3 `npm run eval:import-feedback`: candidate cases for human review; they join the dev split only, never test. (`evals/dataset/feedback/`, D70.)
- [x] 7.4 Feedback metrics per rule and per model in the eval report. (D70.)
- [ ] 7.5 (Optional) `apps/dashboard` in Next.js: reviews, cost per installation, eval history. Install `next` and `react` then. Optional integration: sign-in through latchkey.

**Acceptance:** a thumbs-down or `/codewarden fp` reply produces a candidate case, and a confirmed case appears in the next eval run.

---

## M8: Deploy, dogfood and publish

**Goal:** codewarden runs on real repos and the results are public.

The webhook receiver went live on Vercel early (2026-11-23, D21). M8 adds the parts Vercel can't host: the worker, the scanner sandbox and Temporal (ARCHITECTURE §13.1).

- [x] 8.0 Webhook receiver on Vercel with GitHub Actions CD: PR previews, production on `main` only after CI passes, `/healthz` smoke check, Vercel Git integration off (D21, ARCHITECTURE §13). Live at https://codewarden-theta.vercel.app. Deploys start once Jagrat adds the `VERCEL_TOKEN` secret.
- [x] 8.1 Hosting decision in DECISIONS for the worker and the sandbox (the receiver is settled on Vercel, D21): Fly.io or Railway, or a small VM with Docker, given the sandbox needs a container runtime (ARCHITECTURE §12.7); Temporal Cloud (trial credits) or self-hosted Temporal on the same VM; Postgres on Neon's free tier. Check every free tier's current terms at the time. (v0.1: Jagrat's PC with Docker Desktop, the compose Postgres and Temporal, and a smee.io relay; D37.)
- [x] 8.2 Deploy the worker and the sandbox with platform-managed secrets and a health check, and add a CD job for them after CI. For v0.1 (D37): run the worker, the scanner sandbox and a local receiver on Jagrat's PC with a start script and a health check; no CD job. v0.1 part done: `npm run trial:start` and `npm run trial:health` (D67); the hosted part waits. (Hosted mode live on 2026-11-28, D80: the worker's job runs as GitHub Actions with the Docker sandbox, secrets in GitHub and Vercel, CI publishes the image to GHCR; Temporal remains the self-hosted option.)
- [x] 8.2a Production receiver: confirm `@temporalio/client` and the Postgres driver work from a Vercel function (ARCHITECTURE §12.9); add the App credentials, `DATABASE_URL` and `TEMPORAL_*` as sensitive Vercel production env vars; set the App's webhook URL to `https://codewarden-theta.vercel.app/webhooks`. Deferred until a hosted deployment (D37). (Done 2026-11-28 in hosted mode, D80: the receiver on Vercel dispatches GitHub Actions instead of using `@temporalio/client`; production env vars set; the App's webhook URL is https://codewarden-theta.vercel.app/webhooks.)
- [x] 8.2b (Optional) Custom domain for the receiver (for example a subdomain of Jagrat's domain); update the App's webhook URL, the README and the docs. (Done 2026-11-28: https://codewarden.jagratarora.com on the Vercel project, CNAME set in Cloudflare by Jagrat through Domain Connect; the App's webhook URL points at it; codewarden-theta.vercel.app still answers.)
- [x] 8.3 Install the App on Jagrat's repos (meetai, ai-saas-platform) and collect reviews and feedback until 2026-12-01 (shortened from a week, D35; the README and blog state the real length and PR count). Scan-only reviews without an API key (D38). Done 2026-11-30 (D86): 24 PRs and 25 reviews from 11-27 to 11-30; 20 genuine changes with no findings, 4 planted issues found (37 findings); the README, CHANGELOG and blog carry the counts; hosted feedback verified on codewarden-e2e.
- [x] 8.4 Final eval on the test split (k = 3) and README results refresh. Deferred past v0.1 (D38). 2026-11-28: done with k = 1 on the test split within the US$1 cap (D78); k = 3 waits for budget. Done 2026-11-28: k = 3 for gpt-6-luna on the test split, README refreshed (D84).
- [x] 8.5 Blog post in `C:\Users\hp\Downloads\Jagrat_Portfolio\content\blog\<slug>.md` with front matter `title`, `description`, `date`, `topic`, using the real eval numbers. Deferred past v0.1: it needs the eval numbers (D38). (Live on 2026-11-28: https://www.jagratarora.com/blog/codewarden-ai-security-reviewer, with the D78 numbers; reviewed by Jagrat before publishing.)
- [x] 8.6 Portfolio card: add codewarden to the `projects` array in `Jagrat_Portfolio/src/constants/index.js` with `type: "personal"`; deploy that repo with `npx vercel@latest deploy --prod --yes` (pushing does not deploy). (Live on 2026-11-27 at https://www.jagratarora.com, with Jagrat's go-ahead.)
- [x] 8.7 Record the demo video (script below) and link it in the README. (Recorded on 2026-11-28 by an automated Playwright recorder outside the repo, captioned, scan-only per docs/DEMO.md; linked at the top of the README.)
- [x] 8.8 `SECURITY.md` (private vulnerability reporting through GitHub) and a v0.1.0 changelog. (D67.)

**Acceptance:** the App reviews PRs on real repos, the README has the eval table and demo link, and the blog post is live.

### Demo video script (2 to 3 minutes)

1. (0:00) The problem: scanners flood PRs with false positives, so teams ignore them.
2. (0:20) Open a PR on meetai that adds a SQL query built from user input and a test fixture that only looks like a secret.
3. (0:45) The check run appears; inline comments show one true positive with an exploit scenario and a suggested fix, and the fixture marked as a likely false positive (still visible).
4. (1:20) Click "Commit suggestion"; the next run is clean.
5. (1:40) Terminal: `codewarden scan` on a diff, then the same tool from Claude Code over MCP.
6. (2:05) The eval table: precision, recall, cost per PR per model, and the prompt-injection cases.
7. (2:30) The sandbox and threat-model diagram in one slide; link to the repo.

### Blog post outline

- Why scanner noise is a security problem, not just an annoyance.
- Architecture: scanners in a sandbox, Claude as a triager with no tools, Temporal for durability.
- How the evals work, and the real numbers (precision, recall, F1, cost per PR, latency, refusal rate) across models.
- Prompt-injection defences and the injection test cases.
- What didn't work, and what's next.

### Optional integrations with Jagrat's other projects

- **tracehive:** export worker traces and latency metrics to tracehive.
- **latchkey:** sign-in for the optional dashboard.
- **knitpad, ferrokv, tracehive, latchkey:** install codewarden on their repos as extra dogfooding targets.
