# Status

**Current milestone:** M2 (Claude triage with structured output, prompt caching and cost tracking). M0 and M1 are complete.

**Live:** https://codewarden-theta.vercel.app (Vercel project `codewarden`): the webhook receiver, health check only; webhooks answer 503 until the App exists.

## Last session (2026-11-24): all of M1 (tasks 1.1 to 1.10)

- Finding model with line-independent IDs (`core/src/finding.ts`, D22), severity table (D23), SARIF reader (D24), fixture app with codewarden's own Semgrep rules and real captured output from all three scanners (D25).
- Adapters in `core/src/scanners/`: Semgrep (D26), gitleaks (D27), OSV-Scanner JSON (D28). Each ignores in-repo suppressions and configs by default; verified that a repo `.gitleaks.toml`, `.gitleaksignore` or `osv-scanner.toml` can otherwise hide findings.
- `ScannerRunner` and the local runner (allow-listed env, no shell, timeout, output cap; D29), diff parser and `inDiff` (D30), redaction (D31), the shared `scanDirectory` pipeline and the CLI `scan` (formats, `--fail-on`, exit codes 0/1/2; D32).
- M1 acceptance demonstrated with the real scanners (PLAN.md M1). README documents the CLI.
- Semgrep 1.184.0 runs natively on Windows from `.codewarden/venvs/semgrep` (SETUP.md); gitleaks 8.30.1 in `~/.local/bin`, OSV-Scanner 2.7.0 in `~/go/bin`.

## Next task

PLAN.md task **2.1**: the triage verdict schema (ARCHITECTURE §4.2) and the post-validation policy (patch must parse, touch only the finding's file and stay within ±20 lines; secret and scanner-critical findings can't be dismissed). Reuse `parseUnifiedDiff` for the patch check. Load the claude-api skill before M2's SDK work (2.3): structured output via `messages.parse` + `zodOutputFormat`, explicit `output_config.effort`, no sampling parameters.

## Open issues and blockers

- Task 4.5 (checkout) must delete `.semgrepignore` and `.gitleaksignore` before PR scans (D26, D27). Task 4.6 should report only dependency findings absent from a base-commit scan (D30).
- Renderers for PR comments (2.7, 4.7) must escape paths and text as the CLI does. The code-window reader (M2) must re-check that paths stay inside the root after resolving symlinks, and should redact with `redactText` plus the scan's gitleaks values.
- OSV-Scanner runs online (sends package names and versions to the OSV API); the sandbox needs its offline database (task 6.1, ARCHITECTURE §12.2).
- GitHub's dependency graph may flag the fixture's `lodash@4.17.20` lockfile if Dependabot alerts are enabled; it is deliberate test data.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove the override when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- Semgrep registry rule licensing for a hosted service is undecided (ARCHITECTURE §12.1); codewarden's own rules avoid it for now.
- Verify in M2: `fallbacks` with `messages.parse` in SDK 1.6.0, and which JSON Schema constraints structured outputs enforce.
- The CI deploy jobs have not run yet (no token). Their first run will show whether `vercel deploy --json` output parses as expected.

## Jagrat must do

- **Vercel token:** create one at vercel.com/account/tokens (scope: Jagrat Arora's projects) and add it as the `VERCEL_TOKEN` repo secret.
- **Anthropic API key** (needed for task 2.9; set a spend limit in the Console). **GitHub App registration** (task 4.1).
- **Temporal** (Cloud, or `temporal server start-dev`) and **Postgres** (a Neon project or branch) for M4.
- **Docker Desktop** 4.98.0 is installed; open it once and accept its terms (M6 sandbox tests).

## Last verified commands (2026-11-24, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm ci`, then `npm run check`: pass (386 tests, 2 opt-in skipped). CI green through task 1.9.
- With `CODEWARDEN_{SEMGREP,GITLEAKS,OSV_SCANNER}_BIN` set: `npm run fixtures:plant`, then `npm run dev:cli -- scan packages/core/src/fixtures/vulnerable-app --no-triage` (9 findings, exit 1, about 70 s on Windows).
