# Status

**Target:** v0.1 by **2026-12-01** (D34; day-by-day table in PLAN.md "Schedule"). M7 deferred, dogfooding shortened, eval dataset full size, parallel tracks in worktrees.

**Current milestone:** M2 (Claude triage). M0 and M1 are complete; task 2.1 is done. Parallel tracks started 2026-11-24: M3 3.1 to 3.4, M4 4.1 to 4.5, M6 6.1 to 6.5.

**Live:** https://codewarden-theta.vercel.app (Vercel project `codewarden`): the webhook receiver, health check only; webhooks answer 503 until the App exists.

## Last session (2026-11-24): all of M1 (tasks 1.1 to 1.10), task 2.1, the one-week schedule

- Finding model (D22), severity table (D23), SARIF reader (D24), fixture app with real output from all three scanners (D25); adapters for Semgrep (D26), gitleaks (D27), OSV-Scanner JSON (D28); runner (D29), diff parser (D30), redaction (D31), `scanDirectory` and CLI `scan` (D32). M1 acceptance demonstrated.
- 2.1 `core/src/triage/verdict.ts`: wire schema and `applyTriagePolicy` (D33).
- Schedule to 2026-12-01 and scope cuts agreed with Jagrat (D34).

## Next task

PLAN.md task **2.2**: the prompt builder (frozen system prompt of at least 512 tokens, untrusted-data envelopes, ±30-line code windows with realpath re-check and redaction, `PROMPT_VERSION`). Then 2.3 to 2.8 in order. Merge track branches as they finish.

## Open issues and blockers

- Task 4.5 (checkout) must delete `.semgrepignore` and `.gitleaksignore` before PR scans (D26, D27). Task 4.6 should report only dependency findings absent from a base-commit scan (D30). Renderers for PR comments (2.7, 4.7) must escape paths and text as the CLI does.
- OSV-Scanner runs online (sends package names and versions to the OSV API); the sandbox needs its offline database (task 6.1, ARCHITECTURE §12.2).
- GitHub's dependency graph may flag the fixture's `lodash@4.17.20` lockfile if Dependabot alerts are enabled; it is deliberate test data.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove the override when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- Semgrep registry rule licensing for a hosted service is undecided (ARCHITECTURE §12.1); codewarden's own rules avoid it for now.
- Verify in task 2.3: `fallbacks` with `messages.parse` in SDK 1.6.0.
- The CI deploy jobs have not run yet (no token).

## Jagrat must do (the deadline depends on these)

- **Today (11-24):** Anthropic API key with a Console spend limit (2.9 and the 3.9 comparison runs); `VERCEL_TOKEN` repo secret; a Neon project (`DATABASE_URL`); Temporal Cloud or `temporal server start-dev`; open Docker Desktop 4.98.0 once and accept its terms.
- **11-25:** register the GitHub App from the 4.1 guide; start reviewing draft eval labels.
- **11-26:** finish the label review; hand-grade 20 fixes. **11-27:** approve a worker host. **11-28:** install the App on meetai and ai-saas-platform. **12-01:** record the demo video, publish the blog post.

## Last verified commands (2026-11-24, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm ci`, then `npm run check`: pass (386 tests, 2 opt-in skipped). CI green through task 1.9.
- With `CODEWARDEN_{SEMGREP,GITLEAKS,OSV_SCANNER}_BIN` set: `npm run fixtures:plant`, then `npm run dev:cli -- scan packages/core/src/fixtures/vulnerable-app --no-triage` (9 findings, exit 1, about 70 s on Windows).
