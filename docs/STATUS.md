# Status

**Target:** v0.1 by **2026-12-01** (D35; day-by-day table in PLAN.md "Schedule"). Dogfooding shortened (trial 11-27 to 11-30, D86), eval dataset full size; M7 built early.

**Current milestone:** M8 (v0.1 release): every v0.1 task is done. M0, M1, M4, M5, M6 and M7 (7.1 to 7.4) are built; M2 and M3 are done for v0.1 with OpenAI numbers (D77, D78, D84); the trial is closed (8.3, D86). v0.1.0 is tagged and released (2026-11-30, Jagrat's go-ahead). Deferred past v0.1: 3.3b (more false-positive labels), 3.8 (batch API), the rest of 3.9 (Claude models, a prompt variant; no Anthropic key, D38) and 7.5 (dashboard).

**Live (hosted, D80, D83):** the App `codewarden-review` reviews PRs on `meetai`, `ai-saas-platform` (both public) and `codewarden-e2e` (private) without Jagrat's PC: GitHub → the Vercel receiver (https://codewarden.jagratarora.com/webhooks) → one GitHub Actions run (`review.yml`) per review, Docker sandbox from GHCR, OpenAI triage under the lifetime cap, Neon Postgres. `/codewarden fp|tp` replies from owners, members and collaborators run `feedback.yml` (verified live on 11-30); `reactions.yml` polls every 6 hours. PRs from forks are scanned only, never triaged (D85). Rollback: the smee URL plus `npm run trial:run`.

## Last sessions (2026-11-28 to 11-30): eval extras, fork rule, trial closed

- Eval extras (D84): `gpt-6-luna` k = 3 and low/medium effort (identical verdicts, F1 90.5%), `gpt-6.1-terra` on all 59 (F1 88.2%). README "Results"; files in `evals/results/published/2026-11-28/`.
- Fork PRs are scanned only (D85); the README, INSTALL, MCP guide and `.env.example` tell users to bring their own API key. The CHANGELOG covers hosted mode.
- The trial's final counts (D86): 24 PRs, 25 reviews; 20 genuine changes with no findings, all merged; 4 planted issues found where planted (37 findings); scan-only, so no triage spend. In the README, CHANGELOG and the blog post (updated and pushed to the portfolio).
- Hosted feedback verified: a `tp` reply on codewarden-e2e PR #1 was recorded in Neon and acknowledged. Git Bash rewrites a leading `/` in arguments: use `MSYS_NO_PATHCONV=1` (CLAUDE.md, Windows notes).
- v0.1.0 tagged and released (CHANGELOG dated 2026-11-30). codewarden and ai-saas-platform made public after a full-history gitleaks scan (D87); the portfolio links every personal project's live site and repository.

## Next task

On 12-01 (typescript-eslint 8.73.0 passes the 14-day rule at 17:07 UTC on 11-30): upgrade eslint to >= 10.15.0 and typescript-eslint to >= 8.73.0 with `--before`, remove the `minimatch` override (D15), run `npm run check`. Then the post-v0.1 items as Jagrat chooses.

## Open issues and blockers

- Budget: about US$0.81 of the US$2 cap is left (Neon ledger; sync PC runs with `npm run ledger:import-file`). False positives are 23.5% of pinned-app labels (target 30%, 3.3b).
- Refresh the PC's OSV database weekly if the PC stack is used again (`npm run osv-db:refresh -- .codewarden/osv-db npm`); hosted runs cache theirs per week.
- Verify on a fork PR that the compare API's merge base resolves (D53). Scan reports pass between activities through the workspace, so one review runs on one worker (D52).
- MCP (D66, D69, verify): whether Claude Code passes `ANTHROPIC_API_KEY` to stdio servers and sends progress tokens; Cursor untried.
- gitleaks flags each eval recording's `"key"` field (the SHA-256 request hash that names the file) as `generic-api-key`; checked 2026-11-28, all 321 matches are that hash.
- When an Anthropic key exists (2.9, 3.9): Claude runs and fallback usage sums (D36).

## Jagrat must do

- **After 12-01:** delete `codewarden-e2e` (its demo PR #3 is in the video).
- **Optional:** label more false-positive candidates with `npm run eval:label -- --labeller "Jagrat Arora"` (3.3b, D72); renew the dispatch token before its 90 days end (docs/GITHUB_APP.md "Hosted mode").

## Last verified commands (2026-11-30, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm run check`: pass (980 tests, 43 skipped).
- Hosted feedback: receiver "feedback started", `feedback.yml` run 46363808240 green, one `finding_feedback` row.
