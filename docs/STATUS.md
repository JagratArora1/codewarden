# Status

**Target:** v0.1 by **2026-12-01** (D35; day-by-day table in PLAN.md "Schedule"). Dogfooding shortened (trial from 11-27), eval dataset full size; M7 built early.

**Current milestone:** M8 (v0.1 release). M0, M1, M4, M5, M6 and M7 (7.1 to 7.4) are built; M2 and M3 are done for v0.1 with OpenAI numbers (D77, D78, D84). M8 has one task left: 8.3, the trial, which runs until 12-01. Deferred past v0.1: 3.3b (more false-positive labels), 3.8 (batch API), the rest of 3.9 (Claude models, a prompt variant; no Anthropic key, D38) and 7.5 (dashboard).

**Live (hosted, D80, D83):** the App `codewarden-review` reviews PRs on `meetai` (public), `ai-saas-platform` and `codewarden-e2e` (private) without Jagrat's PC: GitHub → the Vercel receiver (https://codewarden.jagratarora.com/webhooks) → one GitHub Actions run (`review.yml`) per review, Docker sandbox from GHCR, OpenAI triage under the lifetime cap, Neon Postgres. `/codewarden fp|tp` replies from owners, members and collaborators run `feedback.yml`; `reactions.yml` polls every 6 hours. PRs from forks are scanned only, never triaged, so strangers can't spend the key (D85). Proof: codewarden-e2e PR #4, 1 min 22 s, PC stack off. Rollback: the smee URL plus `npm run trial:run`.

## Last session (2026-11-27 to 11-28): hosted mode, OpenAI triage, published eval numbers

- OpenAI as a second triage provider under a lifetime cap (D77), raised from US$1 to US$2 by Jagrat (D82); a review notice at 80% and at the cap.
- Eval numbers on Jagrat's 182 labels (D78, D84): test split 59; `gpt-6-luna` k = 3 (identical verdicts, F1 90.5%), low and medium effort (same verdicts, cheaper and faster), `gpt-6.1-terra` once (F1 88.2%, followed 1 of 3 injected comments). README "Results"; files in `evals/results/published/2026-11-28/`.
- Hosted mode (D80) with Neon, the custom domain (8.2b), hosted feedback with the author-association filter (D83). Reliability: 3-minute heartbeats and 3 scan attempts (D79); the memory-limit test uses a control run (D81).
- Fork PRs scanned only (D85); the README, INSTALL, MCP guide and `.env.example` tell users to bring their own API key.
- Released: the demo video (README), the blog post and the portfolio card (8.5 to 8.7), docs/INSTALL.md. Trial PRs merged after codewarden's review, including ai-saas-platform #4.

## Next task

8.3: keep the trial running to 12-01, then write its final counts (PRs reviewed, findings, true and false positives, feedback replies, cost) into the README, CHANGELOG and blog. Optional: run one `/codewarden fp` reply on a hosted review to verify `feedback.yml` live.

## Open issues and blockers

- Budget: about US$0.81 of the US$2 cap is left (Neon ledger; sync PC runs with `npm run ledger:import-file`). False positives are 23.5% of pinned-app labels (target 30%, 3.3b).
- Refresh the PC's OSV database weekly if the PC stack is used again (`npm run osv-db:refresh -- .codewarden/osv-db npm`); hosted runs cache theirs per week.
- Verify on a fork PR that the compare API's merge base resolves (D53). Scan reports pass between activities through the workspace, so one review runs on one worker (D52).
- MCP (D66, D69, verify): whether Claude Code passes `ANTHROPIC_API_KEY` to stdio servers and sends progress tokens; Cursor untried.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove it when eslint >= 10.15.0 (allowed from 11-28) and typescript-eslint >= 8.73.0 (from 11-30) pass the 14-day rule.
- gitleaks flags each eval recording's `"key"` field (the SHA-256 request hash that names the file) as `generic-api-key`; checked 2026-11-28, all 321 matches are that hash.
- When an Anthropic key exists (2.9, 3.9): Claude runs and fallback usage sums (D36).

## Jagrat must do

- **Nothing blocks v0.1.** Reviews and feedback are hosted; the PC is not needed.
- **After 12-01:** delete `codewarden-e2e` (its demo PR #3 is in the video).
- **Optional:** label more false-positive candidates with `npm run eval:label -- --labeller "Jagrat Arora"` (3.3b, D72); the fine-grained dispatch token expires after 90 days (renewal in docs/GITHUB_APP.md "Hosted mode").

## Last verified commands (2026-11-28, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm run check`: pass (980 tests, 43 skipped).
- `gitleaks dir evals/recordings`: only the request-hash `"key"` fields match.
