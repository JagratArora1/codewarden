# Status

**Current milestone:** M1 (scanner adapters, SARIF, finding model, CLI `scan`). M0 is complete; M1 tasks 1.1 to 1.7 are done.

**Live:** https://codewarden-theta.vercel.app (Vercel project `codewarden`): the webhook receiver, health check only; webhooks answer 503 until the App exists.

## Last session (2026-11-24): tasks 1.1 to 1.7

- 1.1 `core/src/finding.ts`: the finding model (a zod union on `category`), line-independent fingerprint IDs and `buildFindings`; `core/src/severity.ts`: the severity scale and mapping table (D22, D23).
- 1.2 `core/src/sarif.ts`: `readSarif(text, { root })`, validated per run and per result, with scan-root-relative path resolution; `text.ts` and `issues.ts` shared helpers; a repo test rejects invisible Unicode format characters (D24).
- 1.3 Fixture app `core/src/fixtures/vulnerable-app/`, codewarden's own Semgrep rules `core/rules/semgrep/javascript.yml`, `npm run fixtures:plant` (gitignored fake token) and `npm run fixtures:capture` (real output from all three scanners, committed under `core/src/fixtures/scanner-output/`, read by `scanner-output.test.ts`) (D25).
- 1.4 `core/src/scanners/semgrep.ts`: `semgrepCommand()` (vendored rules, `--no-rewrite-rule-ids`, `--disable-nosem`, no telemetry, registry configs refused) and `parseSemgrepSarif()`; `scanners/sarif-findings.ts` shared by SARIF adapters (D26).
- 1.5 `core/src/scanners/gitleaks.ts`: `gitleaksCommand()` (explicit vendored config, `--ignore-gitleaks-allow`, no `--redact`) and `parseGitleaksSarif()` (marker and digest only; raw values in a non-serialisable `secretValues`); `core/src/redaction.ts` holds the marker helpers (D27).
- 1.6 `core/src/scanners/osv-scanner.ts`: `osvScannerCommand()` (JSON, empty vendored config, `--allow-no-lockfiles`, no call analysis) and `parseOsvScannerJson()` (one finding per advisory group with fixed versions and CVSS-based severity); path resolution moved to `scan-path.ts`; provenance fields renamed `runIndex`/`resultIndex` (D28).
- 1.7 `core/src/scanners/runner.ts` (`ScannerRunner`, `ScannerRunError`) and `local-runner.ts` (no shell, allow-listed env, timeout, output cap, process-tree kill, `version()`); an opt-in test runs the real Semgrep and gitleaks and matches the captured finding IDs (D29).
- Semgrep 1.184.0 runs natively on Windows from `.codewarden/venvs/semgrep` (SETUP.md). gitleaks 8.30.1 is in `~/.local/bin`, OSV-Scanner 2.7.0 in `~/go/bin`. ESLint now ignores `.codewarden/`.

## Next task

PLAN.md task **1.8**: the unified diff parser (D16): changed files and added-line ranges; renames, deletions, binary files, CRLF, `\ No newline at end of file`; then `inDiff` filtering of findings (dependency findings count when their lockfile changed). Tests.

## Open issues and blockers

- Task 4.5 (checkout) must delete `.semgrepignore` and `.gitleaksignore` files before PR scans (D26, D27). Renderers (1.10, 2.7) must escape `location.path` (D22). The code-window reader (M2) must re-check that paths stay inside the root after resolving symlinks.
- GitHub's dependency graph may flag the fixture's `lodash@4.17.20` lockfile if Dependabot alerts are enabled; it is deliberate test data.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove the override when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- Semgrep registry rule licensing for a hosted service is undecided (ARCHITECTURE §12.1); codewarden's own rules avoid it for now.
- Verify in M2: `fallbacks` with `messages.parse` in SDK 1.6.0, and which JSON Schema constraints structured outputs enforce.
- The CI deploy jobs have not run yet (no token). Their first run will show whether `vercel deploy --json` output parses as expected.

## Jagrat must do

- **Vercel token:** create one at vercel.com/account/tokens (scope: Jagrat Arora's projects) and add it as the `VERCEL_TOKEN` repo secret.
- **Anthropic API key** (from task 2.9; set a spend limit in the Console). **GitHub App registration** (task 4.1).
- **Temporal** (Cloud, or `temporal server start-dev`) and **Postgres** (a Neon project or branch) for M4.
- **Docker Desktop** 4.98.0 is installed; open it once and accept its terms (M6 sandbox tests).

## Last verified commands (2026-11-24, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm ci`, then `npm run check`: pass locally. `npm run fixtures:capture` with the three scanner paths set: writes the committed outputs.
