# Status

**Project state: v0.1 complete (2026-12-01).** v0.1.0 is tagged and released (2026-11-30), the repository is public (D87), and every v0.1 task in PLAN.md is ticked. M0 to M8 are done for v0.1: M2 and M3 with OpenAI numbers (D77, D78, D84), the trial closed with its final counts (8.3, D86). Deferred past v0.1, none of them blocking: 3.3b (more false-positive labels), 3.8 (batch API), the rest of 3.9 (Claude models and a prompt variant; no Anthropic key, D38) and 7.5 (dashboard).

**Live (hosted, D80, D83):** the App `codewarden-review` reviews PRs on `meetai`, `ai-saas-platform` (both public) and `codewarden-e2e` (private) without Jagrat's PC: GitHub → the Vercel receiver (https://codewarden.jagratarora.com/webhooks) → one GitHub Actions run (`review.yml`) per review, Docker sandbox from GHCR, OpenAI triage under the US$2 lifetime cap, Neon Postgres. `/codewarden fp|tp` replies from owners, members and collaborators run `feedback.yml`; `reactions.yml` polls every 6 hours. PRs from forks are scanned only, never triaged (D85). Rollback: the smee URL plus `npm run trial:run`.

## Last session (2026-11-30 to 12-01): release and close-out

- Trial closed (D86), v0.1.0 released, both repos public (D87), hosted feedback verified live (a `tp` and an `fp` reply recorded in Neon and acknowledged).
- eslint 10.15.0 and typescript-eslint 8.73.0 (`--before=2026-11-17`); the `minimatch` override is gone (D15), `npm audit` is clean. The new rule `no-unsafe-class-instance-assignment` needed one typed `it.each` table in `client.test.ts`.
- https://codewarden.jagratarora.com now serves a project page (D88): fixed HTML, no script, a hash-based CSP. CLAUDE.md's OpenAI rule now says US$2 (D82). Outside this repo: meetai and ai-saas-platform got a new UI and subdomains (meetai.jagratarora.com, infini.jagratarora.com); the portfolio links every project.

## Next task

None for v0.1. If work resumes, pick from the deferred items above (3.9 and 3.8 need an Anthropic key; 3.3b needs Jagrat's labels).

## Open issues and blockers

- Budget: about US$0.81 of the US$2 cap is left (Neon ledger; sync PC runs with `npm run ledger:import-file`). False positives are 23.5% of pinned-app labels (target 30%, 3.3b).
- GitHub disables scheduled workflows in a public repository after 60 days without activity: re-enable `reactions.yml` in the Actions tab if GitHub emails about it (D87).
- The dispatch token expires about 2027-02-26 (90 days from 2026-11-28); renewal in docs/GITHUB_APP.md "Hosted mode".
- Verify on a fork PR that the compare API's merge base resolves (D53). MCP (D66, D69, verify): whether Claude Code passes `ANTHROPIC_API_KEY` to stdio servers and sends progress tokens; Cursor untried.
- gitleaks flags each eval recording's `"key"` field (the SHA-256 request hash that names the file) as `generic-api-key`; all matches are that hash (checked 2026-11-28 and 11-30).
- Local leftovers on Jagrat's PC, kept on purpose: branch `track/m4` (one commit renumbering D41, the rest landed under other commits) and the `codewarden-tracks/m6` worktree with uncommitted changes.

## Jagrat must do

- **Now (12-01 or later):** delete `codewarden-e2e` (its demo PR #3 is in the video).
- **Optional:** label more false-positive candidates with `npm run eval:label -- --labeller "Jagrat Arora"` (3.3b, D72).

## Last verified commands (2026-12-01, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm run check`: pass (981 tests, 43 skipped).
- `npm audit`: 0 vulnerabilities.
