# Status

**Target:** v0.1 by **2026-12-01** (D35; day-by-day table in PLAN.md "Schedule"). M7 deferred, dogfooding shortened, eval dataset full size.

**Current milestone:** M8 (v0.1 release). M0, M1, M4 and M6 are complete. M2 is done except the live run (2.9, waits for an API key, D38). M3 is built (3.1, 3.2, 3.3a, 3.5, 3.6, 3.7, 3.10; the gate is synthetic until a live run, D64); labelling is Jagrat's (D38). M5 is built (5.1 to 5.4, D66); its "triaged findings from Claude Code" acceptance waits for an API key. M8: 8.2 (v0.1 part, D67) and 8.8 done. M7 (feedback loop) is built (7.1 to 7.4, D70), ahead of plan while the rest waits on the trial, labels and a key.

**Live:** the App `codewarden-review` reviews PRs on the private `JagratArora1/codewarden-e2e` while the receiver, relay and worker run on the PC (docs/GITHUB_APP.md step 8: `npm run trial:start`, then three commands; `npm run trial:health`). It scans in the Docker sandbox (D57). https://codewarden-theta.vercel.app serves only the health check.

## Last session (2026-11-26): M3 3.7 and 3.10, M5, M8 8.2 and 8.8, webhook rotation

- M3: deterministic fix checks on untrusted patches (D63); the CI gate replays a synthetic harness dataset against `evals/baseline.json` (D64). README refreshed.
- M5: the stdio MCP server (`npm run mcp`, docs/MCP.md) with a realpath allow-list, a per-session cache, one-at-a-time scans and a session budget (D66); then Docker sandbox mode, `list_findings` paging, cancellation and progress (D69). Built by agents in worktrees, merged and reviewed.
- M7: `/codewarden fp|tp` replies, hourly reaction polling, `npm run eval:import-feedback`, feedback metrics (D70). Migration 0002 adds `finding_feedback` (applied by `trial:start` or `npm run db:migrate`).
- M8: `npm run trial:start` and `npm run trial:health` (D67); SECURITY.md and CHANGELOG.md. A flaky orchestrator concurrency test was made deterministic.
- The webhook secret and smee channel were renewed after the infection with the new `npm run app:rotate-webhook` (D65); GitHub's hook URL was checked against `.env` afterwards.

## Next task

The trial from 11-27 (Claude adds meetai and ai-saas-platform to the App and opens the PRs; see "Jagrat must do"), the demo script and PR, and the portfolio card (deploy needs a go-ahead). With an API key: 2.9, M5's acceptance from Claude Code, live evals.

## Open issues and blockers

- Eval numbers need labels (Jagrat, D38) and, for live runs, an API key: `npm run eval` reports "nothing to score" until then. 348 candidates wait (`npm run eval:validate` lists them; D71).
- Sandboxed reviews take about 5 minutes on the PC; refresh the OSV database weekly (`npm run osv-db:refresh -- .codewarden/osv-db npm`; `trial:health` flags archives older than 7 days). Abandoned checkout workspaces older than a day are swept at worker start (D68).
- Verify on a fork PR that the compare API's merge base resolves (D53). Scan reports pass between activities through the workspace, so one review runs on one worker (D52); fine for the single-PC trial.
- MCP (D66, D69, verify): whether Claude Code passes `ANTHROPIC_API_KEY` to stdio servers and sends progress tokens; Cursor untried.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove it when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- 27 codewarden Semgrep rules (D71); watch their noise on the trial repos. When an API key exists (2.9): check fallback usage sums (D36).

## Jagrat must do (the deadline depends on these)

- **Before 11-28, because of the infection:** revoke and renew the GitHub CLI token (Settings → Applications → Authorized OAuth Apps → GitHub CLI → Revoke, then `gh auth login`). Copy the final `.env` into a password manager. (Done on 11-26: the App private key was replaced and the old one deleted, verified against GitHub; the webhook secret and smee channel were renewed, D65.)
- **First thing on 11-27 (2 minutes):** App settings → Install App → the gear next to JagratArora1 (Configure) → Repository access → add **meetai** and **ai-saas-platform** → Save. (GitHub refused this through the CLI's token: it needs a classic token.) The 13 trial branches are pushed; Claude opens the PRs once the App can see them. Keep the PC on with Docker running; the receiver, relay and worker run in minimized windows. Copy `.env` into a password manager.
- **ai-saas-platform (found by the trial prep, 11-26):** failed Replicate calls logged the error object, whose request headers hold `REPLICATE_API_TOKEN`; check the Vercel logs and rotate the token (the trial's fix PR stops the logging). Note: fnm.exe is gone, but its Node 22.22.1 remains in `AppData\Roaming\fnm` and another project (`ffwt-342`) uses it; it has no infection marker.
- **12-01:** record the demo video. **After the trial:** delete `codewarden-e2e`. **Whenever convenient:** label eval candidates with `npm run eval:label -- --labeller "Jagrat Arora"` (after `npm run eval:fetch`; one key per answer, resumable; `evals/LABELLING.md`, D72).

## Last verified commands (2026-11-26, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm run check`: pass (829 tests, 37 skipped) after merging M5, M8, the MCP follow-ups and M7.
- `npm run app:rotate-webhook`: the App's hook URL matches `.env` afterwards (checked with `GET /app/hook/config`, compared without printing).
