# Status

**Target:** v0.1 by **2026-12-01** (D35; day-by-day table in PLAN.md "Schedule"). M7 deferred, dogfooding shortened, eval dataset full size, parallel tracks in worktrees.

**Current milestone:** M2 (Claude triage). M0 and M1 are complete; tasks 2.1 to 2.8 are done; M2 acceptance needs the live run (2.9) once a key exists (2.3b cancelled, 2.9 deferred). Tracks (stopped; this session coordinates): landed M3 3.1 (D40), M4 4.1 (App guide `docs/GITHUB_APP.md`, smee relay, D42) 4.2 (receiver: dedupe, 202, audit, D47) and 4.3 (`packages/db`, migrations, append-only audit, D49), M6 6.2 (Docker runner, OSV database refresher, D43).

**Live:** https://codewarden-theta.vercel.app (Vercel project `codewarden`): the webhook receiver, health check only; webhooks answer 503 until the App exists.

## Last session (2026-11-24): all of M1 (tasks 1.1 to 1.10), tasks 2.1 to 2.8, the one-week schedule

- Finding model (D22), severity table (D23), SARIF reader (D24), fixture app with real output from all three scanners (D25); adapters for Semgrep (D26), gitleaks (D27), OSV-Scanner JSON (D28); runner (D29), diff parser (D30), redaction (D31), `scanDirectory` and CLI `scan` (D32). M1 acceptance demonstrated.
- M2 so far, in `core/src/triage/` and `core/src/pricing.ts`: the verdict schema and policy (2.1, D33), the prompt builder with a pinned `PROMPT_VERSION`, unforgeable envelopes and realpath-checked, redacted code windows (2.2, D34), `callTriage` via beta `create` with our own validation, fallbacks, and refusals as results (2.3, D36), and pricing checked against the live page with a `BudgetGuard` (2.4, D39), and `triageFindings` with per-call logging (2.5, 2.6, D41), the Markdown sanitiser (2.7, D45), and CLI triage when credentials exist (2.8, D46).
- Planning decisions: v0.1 by 2026-12-01 (D35); the trial worker runs on Jagrat's PC (D37); Claude is for coding only, so no CLI triage backend (2.3b cancelled) and live evals wait for an API key (D38). OSV-Scanner now gets `--no-ignore`, so `.gitignore` can't hide a lockfile (D44, found by M3).

## Next task

Finish M4 4.4 (started 11-24, uncommitted in the main checkout): Temporal 1.25.0 is installed; `apps/worker/src/{review-contract,workflows,activities,main}.ts` and `apps/github-app/src/temporal-starter.ts` are written but untested. Remaining: workflow tests against the Docker Temporal when `TEMPORAL_ADDRESS` is set (skipped otherwise), a starter unit test, wiring the starter into `local.ts`, exports, D50, PLAN/STATUS. Then 4.5, the M6 and M3 leftovers, 4.6 to 4.8, M5.

## Open issues and blockers

- Task 4.5 (checkout) must delete `.semgrepignore` and `.gitleaksignore` before PR scans (D26, D27). Task 4.6 should report only dependency findings absent from a base-commit scan (D30). Renderers for PR comments (2.7, 4.7) must escape paths and text as the CLI does.
- OSV-Scanner runs online (sends package names and versions to the OSV API); the sandbox needs its offline database (task 6.1, ARCHITECTURE §12.2).
- The fixture's `lodash@4.17.20` lockfile may raise Dependabot alerts (deliberate test data). Semgrep registry rule licensing for a hosted service is undecided (ARCHITECTURE §12.1); codewarden's own rules avoid it.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove the override when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- M3 findings to act on: dependency findings can't show whether a package is dev-only (the triage prompt sees lockfile line 1); only 11 of about 289 Juice Shop and NodeGoat candidates are SAST, so more of codewarden's own Semgrep rules would help (needs a decision); Juice Shop scans need `CODEWARDEN_SCAN_TIMEOUT_SECONDS` of 600 or more.
- When an API key exists (2.9): verify that a fallback response's top-level usage equals the sum of its iterations (D36).

## Jagrat must do (the deadline depends on these)

- **Done (11-24):** Docker Desktop terms accepted; the compose Postgres and Temporal run locally.
- **Done (11-24):** the GitHub App is registered as `codewarden-review` with `npm run setup:app` (D48); its credentials and smee channel are in `.env` (copy them into a password manager); a redelivered `ping` passed the signature check through the relay.
- **11-28 to 12-01:** install the App on meetai and ai-saas-platform; keep the PC on with Docker running; open real PRs.
- **12-01:** record the demo video.
- **Whenever convenient (not blocking v0.1):** label the eval candidates (D38).
- Not needed for v0.1: an API key, Neon, Temporal Cloud, a cloud host, `VERCEL_TOKEN`. Eval numbers wait for an API key (D38).

## Last verified commands (2026-11-24, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm ci`, then `npm run check`: pass (449 tests, 2 opt-in skipped). CI green through task 2.3.
- With `CODEWARDEN_{SEMGREP,GITLEAKS,OSV_SCANNER}_BIN` set: `npm run fixtures:plant`, then `npm run dev:cli -- scan packages/core/src/fixtures/vulnerable-app --no-triage` (9 findings, exit 1, about 70 s on Windows).
