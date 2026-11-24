# Status

**Target:** v0.1 by **2026-12-01** (D35; day-by-day table in PLAN.md "Schedule"). M7 deferred, dogfooding shortened, eval dataset full size, parallel tracks in worktrees.

**Current milestone:** M2 (Claude triage). M0 and M1 are complete; tasks 2.1 to 2.3 are done. Parallel tracks started 2026-11-24: M3 3.1 to 3.4, M4 4.1 to 4.5, M6 6.1 to 6.5.

**Live:** https://codewarden-theta.vercel.app (Vercel project `codewarden`): the webhook receiver, health check only; webhooks answer 503 until the App exists.

## Last session (2026-11-24): all of M1 (tasks 1.1 to 1.10), tasks 2.1 to 2.3, the one-week schedule

- Finding model (D22), severity table (D23), SARIF reader (D24), fixture app with real output from all three scanners (D25); adapters for Semgrep (D26), gitleaks (D27), OSV-Scanner JSON (D28); runner (D29), diff parser (D30), redaction (D31), `scanDirectory` and CLI `scan` (D32). M1 acceptance demonstrated.
- 2.1 `core/src/triage/verdict.ts`: wire schema and `applyTriagePolicy` (D33).
- 2.2 `core/src/triage/prompt.ts`: frozen ASCII system prompt, pinned `PROMPT_VERSION`, unforgeable envelopes, realpath-checked code windows redacted whole (redaction now keeps line counts), two cache breakpoints (D34).
- 2.3 `core/src/triage/client.ts`: `callTriage` via beta `create` + `betaZodOutputFormat` and our own validation, server-side fallbacks where supported, refusals and unusable output as results with usage per model and latency, `TriageApiError` with `retryable` (D36).
- Schedule to 2026-12-01 and scope cuts agreed with Jagrat (D35).

## Next task

PLAN.md task **2.4**: pricing and the cost tracker: a dated per-model rate table (check the live pricing page or the claude-api skill when implementing), usage per model (`CallMeta.usage`) to USD including cache reads and writes, batch discount, the Haiku 5.5 long-prompt tier, and a per-PR budget guard. Then 2.5 to 2.8. Merge track branches as they finish.

## Open issues and blockers

- Task 4.5 (checkout) must delete `.semgrepignore` and `.gitleaksignore` before PR scans (D26, D27). Task 4.6 should report only dependency findings absent from a base-commit scan (D30). Renderers for PR comments (2.7, 4.7) must escape paths and text as the CLI does.
- OSV-Scanner runs online (sends package names and versions to the OSV API); the sandbox needs its offline database (task 6.1, ARCHITECTURE §12.2).
- GitHub's dependency graph may flag the fixture's `lodash@4.17.20` lockfile if Dependabot alerts are enabled; it is deliberate test data.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove the override when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- Semgrep registry rule licensing for a hosted service is undecided (ARCHITECTURE §12.1); codewarden's own rules avoid it for now.
- Verify in task 2.9: whether a fallback response's top-level usage equals the sum of its iterations (D36).
- The CI deploy jobs have not run yet (no token).

## Jagrat must do (the deadline depends on these)

- **Today (11-24):** open Docker Desktop 4.98.0 once and accept its terms (M6 sandbox tests; also local Postgres and Temporal through `docker compose`).
- **11-25:** Anthropic API key with a Console spend limit (2.9 live run, 3.9 comparison runs); register the GitHub App from the 4.1 guide; start reviewing draft eval labels.
- **11-26:** finish the label review; hand-grade 20 fixes. **11-27:** approve a worker host; Temporal Cloud. **11-28:** a Neon project (`DATABASE_URL`); `VERCEL_TOKEN` repo secret (manual deploys work without it); install the App on meetai and ai-saas-platform. **12-01:** record the demo video, publish the blog post.

## Last verified commands (2026-11-24, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm ci`, then `npm run check`: pass (422 tests, 2 opt-in skipped). CI green through task 2.1.
- With `CODEWARDEN_{SEMGREP,GITLEAKS,OSV_SCANNER}_BIN` set: `npm run fixtures:plant`, then `npm run dev:cli -- scan packages/core/src/fixtures/vulnerable-app --no-triage` (9 findings, exit 1, about 70 s on Windows).
