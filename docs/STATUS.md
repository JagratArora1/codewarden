# Status

**Target:** v0.1 by **2026-12-01** (D35; day-by-day table in PLAN.md "Schedule"). M7 deferred, dogfooding shortened, eval dataset full size.

**Current milestone:** M4 (GitHub App). M0 and M1 are complete; M2 is done except the live run (2.9, waits for an API key, D38). M4: 4.1 to 4.9 are done; the M4 acceptance runs are next. Landed earlier from tracks: M3 3.1 (D40), M6 6.2 (Docker runner, OSV database refresher, D43).

**Live:** the App `codewarden-review` reviews PRs on the private `JagratArora1/codewarden-e2e` while the receiver, relay and worker run on the PC (docs/GITHUB_APP.md step 8). https://codewarden-theta.vercel.app serves only the health check (no App credentials on Vercel, D37).

## Last session (2026-11-25): M4 tasks 4.4 to 4.7 and the end-to-end run (4.9)

- 4.4: the `reviewPullRequest` Temporal workflow (four activity groups, `neutral` check run on failure) and the receiver's Temporal starter (`ALLOW_DUPLICATE_FAILED_ONLY`) (D50).
- 4.5: the checkout. Token only in the environment; host git config, hooks, symlinks and submodules shut out; size limits before writing (D51). 4.6: the scan and triage activities. Dependency findings are compared with a base scan; triage is skipped without a key (D52).
- 4.7: Octokit with App auth. The merge base comes from the compare API; one review per commit; markers count only when the bot wrote them; untrusted text is sanitised (D53).
- 4.8: hourly review limit from audit rows, daily budget from the usage ledger, audit rows for every GitHub action and triage run (D55).
- 4.9 (before 4.8, D54): PR #1 on `codewarden-e2e` got a `failure` check run and 8 inline comments in about a minute; a second push repeated none. Postgres has 2 deliveries and 2 audit rows. `pull_request` payloads survive smee.io.
- The PC had a file infector (10-22 to 11-25). The scanner, gh and git tool binaries were checked clean before the run. `.env` now holds the trial settings (local Postgres, local scanners).

## Next task

Demonstrate the remaining M4 acceptance: a redelivered webhook creates no duplicate, a forged signature gets 401 and an audit row, and a worker killed mid-review completes the review after a restart. Then the M6 leftovers: 6.1, 6.3 and 6.4 are uncommitted in `../codewarden-tracks/m6` (the image's version-check build step fails), then 6.5. Then M3 3.2 to 3.4 (`../codewarden-tracks/m3`), then M5.

## Open issues and blockers

- The scanner image doesn't build (6.1), so the trial uses local scanners (D54); switch `.env` to `CODEWARDEN_SANDBOX=docker` once it does. In local mode OSV-Scanner queries the OSV API (package names and versions only).
- Verify on a fork PR that the compare API's merge base resolves (D53). The model-written review summary waits for an API key (D53).
- Scan reports are handed between activities through the workspace, so one review's activities must run on one worker (D52); fine for the single-PC trial.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove the override when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- M3 findings: dependency findings can't show dev-only packages; few SAST candidates (more codewarden Semgrep rules need a decision); Juice Shop needs `CODEWARDEN_SCAN_TIMEOUT_SECONDS` of 600 or more.
- When an API key exists (2.9): check that a fallback response's top-level usage equals the sum of its iterations (D36).

## Jagrat must do (the deadline depends on these)

- **Before 11-28, because of the infection:** rotate the App private key (App settings → Generate a private key, put it in `.env`, delete the old one). Revoke and renew the GitHub CLI token. Renew the webhook secret and smee channel (docs/GITHUB_APP.md "If something leaks"). Copy the final `.env` values into a password manager.
- **11-28 to 12-01:** install the App on meetai and ai-saas-platform (only those). Keep the PC on with Docker running and the three commands from step 8 running. Open real PRs.
- **12-01:** record the demo video. **After the trial:** delete `codewarden-e2e`. **Whenever convenient:** label the eval candidates (D38). Not needed for v0.1: an API key, Neon, Temporal Cloud, a cloud host, `VERCEL_TOKEN`.

## Last verified commands (2026-11-25, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm run check`: pass (632 tests; 13 database and Temporal integration tests skip without `DATABASE_URL` and `TEMPORAL_ADDRESS`). With both set to the docker-compose services, those pass too. CI green through 4.7.
- `docker compose up -d postgres temporal`, `npm run db:migrate`, then `dev:receiver`, `dev:webhooks` and `dev:worker`: reviewed PR #1 on `codewarden-e2e` end to end.
