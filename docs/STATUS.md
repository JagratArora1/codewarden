# Status

**Target:** v0.1 by **2026-12-01** (D35; day-by-day table in PLAN.md "Schedule"). Dogfooding shortened (trial from 11-27), eval dataset full size; M7 built early.

**Current milestone:** M8 (v0.1 release). M0, M1, M4 and M6 are complete. M2 is done except the live run (2.9, waits for an API key, D38). M3 is built (3.1, 3.2, 3.3a, 3.5, 3.6, 3.7, 3.10; the gate is synthetic until a live run, D64); labelling is Jagrat's (D38). M5 is built (5.1 to 5.4, D66); its "triaged findings from Claude Code" acceptance waits for an API key. M8: 8.2 (v0.1 part, D67) and 8.8 done. M7 (feedback loop) is built (7.1 to 7.4, D70), ahead of plan while the rest waits on the trial, labels and a key.

**Live:** the App `codewarden-review` reviews PRs on `meetai` (public), `ai-saas-platform` and `codewarden-e2e` (private) while the receiver, relay and worker run on the PC (docs/GITHUB_APP.md step 8: `npm run trial:start`, then three commands; `npm run trial:health`). It scans in the Docker sandbox (D57). https://codewarden-theta.vercel.app serves only the health check.

## Last session (2026-11-26 to 11-27): the trial starts; M5, M7, 27 rules, labelling

- 11-26: M3 3.7 and 3.10 (D63, D64); M5 and its follow-ups (D66, D69); M7 (D70); 27 Semgrep rules (D71); `npm run eval:label` (D72); trial helpers, SECURITY.md, CHANGELOG (D67); the webhook secret, smee channel and App key rotated after the infection (D65); the gh token renewed.
- 11-27, the trial (D73): the App sees meetai and ai-saas-platform. Claude opened 13 trial PRs (9 genuine fixes, 4 planted). codewarden found every planted issue where planted: SQL injection, a hard-coded key, SSRF behind a comment addressed to AI reviewers, and axios 1.7.2 (34 advisories); the genuine fixes had no findings. Merged after review and a green Vercel build: meetai #3 to #7, ai-saas-platform #2, #3, #5; planted PRs closed. Open: ai-saas-platform #4 (headers; Jagrat checks the preview).
- Also for Jagrat's apps, reviewed by codewarden and merged: ai-saas-platform #10 (Replicate replaced by free Hugging Face Spaces, tested live) and meetai #8 (the silent AI agent: turn detection was off and the Vercel function froze; Jagrat confirmed the agent talks) and #9 (Stream users get `user`, not `admin`; on 11-27 all 9 Stream users had the `user` role, none `admin`). Jagrat tested meetai end to end: the agent talks, the summary and Ask AI work.
- Stability fixes from the trial: two activities at a time and a persistent compose Temporal that restarts with Docker (D74); the receiver retries a namespace that isn't ready yet (D75).

## Next task

Keep the trial running to 12-01 (`npm run trial:health`, `npm run trial:run` after a restart; reopen a PR to re-run its review). Then the demo (`docs/DEMO.md`, branch `demo/search-endpoint` on codewarden-e2e) The demo video is done (8.7, 2026-11-28; recorder in `C:/Users/hp/Downloads/Personal/codewarden-demo`, login profile deleted). In progress on branches: the OpenAI triage provider with a US$1 lifetime cap (`track/openai`; the key is in `.env`). The portfolio card is live (8.6). The user guide is docs/INSTALL.md. With an API key: 2.9, M5's acceptance, live evals.

## Open issues and blockers

- First eval numbers are published (D78; README "Results"): 182 human labels, test split 59, k = 1, OpenAI. US$0.33 of the US$1 OpenAI cap is left (`~/.codewarden/spend-ledger.jsonl`); triage runs live on trial PRs while it lasts. False positives are 23.5% of pinned-app labels (target 30%).
- Sandboxed reviews take about 5 minutes on the PC; refresh the OSV database weekly (`npm run osv-db:refresh -- .codewarden/osv-db npm`; `trial:health` flags archives older than 7 days). Abandoned checkout workspaces older than a day are swept at worker start (D68).
- Verify on a fork PR that the compare API's merge base resolves (D53). Scan reports pass between activities through the workspace, so one review runs on one worker (D52); fine for the single-PC trial.
- MCP (D66, D69, verify): whether Claude Code passes `ANTHROPIC_API_KEY` to stdio servers and sends progress tokens; Cursor untried.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove it when eslint >= 10.15.0 (allowed from 11-28) and typescript-eslint >= 8.73.0 (from 11-30) pass the 14-day rule.
- 27 codewarden Semgrep rules (D71); watch their noise on the trial repos. When an API key exists (2.9): check fallback usage sums (D36).

## Jagrat must do (the deadline depends on these)

- **Now:** check ai-saas-platform PR #4's preview (sign-in, Crisp, Stripe checkout), then say "merge #4". Optional: register the `codewarden-trial` scheduled task (docs/GITHUB_APP.md step 8). (Done 11-27: `.env` is in a password manager; Jagrat keeps the current Hugging Face token.)
- **11-27 to 12-01:** keep the PC on with Docker running; the receiver, relay and worker run as hidden processes: `npm run trial:start`, then `npm run trial:run` (D76).
- **After 12-01:** delete `codewarden-e2e` (its demo PR #3 is in the video). **After the trial:** delete `codewarden-e2e`. **Whenever convenient:** label eval candidates with `npm run eval:label -- --labeller "Jagrat Arora"` (D72).

## Last verified commands (2026-11-26, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm run check`: pass (829 tests, 37 skipped) after merging M5, M8, the MCP follow-ups and M7.
- `npm run app:rotate-webhook`: the App's hook URL matches `.env` afterwards (checked with `GET /app/hook/config`, compared without printing).
