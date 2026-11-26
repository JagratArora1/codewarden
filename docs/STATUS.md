# Status

**Target:** v0.1 by **2026-12-01** (D35; day-by-day table in PLAN.md "Schedule"). M7 deferred, dogfooding shortened, eval dataset full size.

**Current milestone:** M3 (evals). M0, M1, M4 and M6 are complete (M4 acceptance D56; M6 CI suite green, D60). M2 is done except the live run (2.9, waits for an API key, D38). M3: 3.1, 3.2, 3.3a, 3.5, 3.6, 3.7 and 3.10 done (the gate is synthetic until a live run, D64); 3.4's diffs captured; labelling is Jagrat's (D38).

**Live:** the App `codewarden-review` reviews PRs on the private `JagratArora1/codewarden-e2e` while the receiver, relay and worker run on the PC (docs/GITHUB_APP.md step 8); it scans in the Docker sandbox (D57). https://codewarden-theta.vercel.app serves only the health check.

## Last session (2026-11-25): M4 4.4 to 4.9 and acceptance, M6, M3 3.2 to 3.5

- M4: the Temporal workflow and starter (D50), the isolated checkout (D51), scan and triage activities (D52), check runs and reviews with bot-only markers (D53), rate limits, budgets and audit rows (D55), heartbeats (D56). End to end on `codewarden-e2e` (D54); acceptance shown: a redelivery is ignored, a forged webhook gets 401 and an audit row, a worker killed mid-scan finishes the review.
- M6: the sandbox image builds (gitleaks version stamp), the isolation and hostile-repo suites pass in CI (`sandbox` job; `services` runs the Postgres and Temporal tests), the scan-root bug in Docker mode is fixed, the trial scans in the sandbox (D57, D60). Threat model reviewed; codewarden scans itself clean (D58).
- M3: Juice Shop v20.4.0 and NodeGoat pinned and fetched (`npm run eval:fetch`), captured with `npm run eval:capture` (289 candidates, D59); 19 hand-made diffs with 8 prompt-injection twins (27 candidates, D60); the replay runner `npm run eval` with request-hash recordings (D61).
- The PC had a file infector until 11-25; every scanner, gh, git and Node binary used was checked clean.

## Next task

M5 (an agent is building it in `../codewarden-tracks/m5`) and M8 8.2 and 8.8 (an agent in `../codewarden-tracks/m8`): integrate both and demonstrate M5's acceptance. Then the other M8 v0.1 items (README, demo).

## Open issues and blockers

- Eval numbers need labels (Jagrat, D38) and, for live runs, an API key: `npm run eval` reports "nothing to score" until then. 316 candidates wait (`npm run eval:validate` lists them).
- Sandboxed reviews take about 5 minutes on the PC; refresh the OSV database weekly (`npm run osv-db:refresh -- .codewarden/osv-db npm`). A worker killed during the checkout leaves that attempt's workspace behind (D56).
- Verify on a fork PR that the compare API's merge base resolves (D53). The model-written review summary waits for an API key.
- Scan reports pass between activities through the workspace, so one review's activities must run on one worker (D52); fine for the single-PC trial.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove it when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- Only 4 codewarden Semgrep rules: few SAST candidates (11 in Juice Shop); more rules need a decision. When an API key exists (2.9): check fallback usage sums (D36).

## Jagrat must do (the deadline depends on these)

- **Before 11-28, because of the infection:** rotate the App private key (App settings → Generate a private key, put it in `.env`, delete the old one). Revoke and renew the GitHub CLI token. (The webhook secret and smee channel were renewed on 11-26 with `npm run app:rotate-webhook`, D65.) Copy the final `.env` into a password manager.
- **11-28 to 12-01:** install the App on meetai and ai-saas-platform (only those). Keep the PC on with Docker running and the three commands from step 8 running. Open real PRs.
- **12-01:** record the demo video. **After the trial:** delete `codewarden-e2e`. **Whenever convenient:** label eval candidates in `evals/dataset/cases/` (D38; `evals/dataset/diffs/README.md` says what each diff was written to contain).

## Last verified commands (2026-11-25, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm run check`: pass (642 tests). CI green on every job, including `sandbox` (image build and isolation suites) and `services` (Postgres and Temporal).
- Step 8 of docs/GITHUB_APP.md with `CODEWARDEN_SANDBOX=docker`: reviewed `codewarden-e2e` PR #1 end to end in the sandbox; `npm run eval` (offline): "nothing to score" until labels exist.
