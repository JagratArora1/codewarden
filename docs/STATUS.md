# Status

**Current milestone:** M1 (scanner adapters, SARIF, finding model, CLI `scan`). M0 is complete; M1 tasks 1.1 and 1.2 are done.

**Live:** https://codewarden-theta.vercel.app (Vercel project `codewarden`): the webhook receiver, health check only; webhooks answer 503 until the App exists.

## Last session (2026-11-24): finding model (1.1) and SARIF reader (1.2)

- `packages/core/src/finding.ts`: `FindingSchema`, a zod union on `category` (secret and dependency findings must carry their extra fields), safe repo-relative paths, and `buildFindings(drafts)`, which cleans scanner text, caps lengths, normalises CWE/OWASP tags, assigns IDs, and returns invalid drafts with value-free reasons (D22).
- Fingerprint: sha256 over `[scheme, tool, ruleId, path, content, occurrence]`, 32 hex characters, no line numbers. Content is the matched code (SAST), the secret's digest (never the raw text) or the package identity. A known-answer test pins it.
- `packages/core/src/severity.ts`: the scale, its ordering for `--fail-on`, and the one mapping table (SARIF level, Semgrep, CVSS bands, GHSA, gitleaks → high) (D23).
- ARCHITECTURE §4.1 records what was built; §12.10 adds the open question of suppressions inside the scanned repo.
- `packages/core/src/sarif.ts` (1.2): `readSarif(text, { root })` validates log, run and result separately, resolves rule, level, message and a root-relative path (uriBaseId, file URIs, artifact indexes; refuses anything outside the root), and skips malformed results with value-free reasons (D24). `text.ts` now holds the shared text cleaning; a repo test rejects invisible Unicode format characters in source.
- Local env fix: `node_modules/@codewarden/*` links pointed at the repo's old path (`Downloads/codewarden`), so the full typecheck failed locally. `npm ci` rebuilt them from the lockfile; the full check now passes locally too.

## Next task

PLAN.md task **1.3**: the fixture project in `packages/core/src/fixtures/vulnerable-app/` and real SARIF from each scanner. gitleaks 8.30.1 and OSV-Scanner 2.7.0 are installed (`~/.local/bin`, `~/go/bin`); Semgrep is not yet.

## Open issues and blockers

- Heads-ups for 1.4 to 1.6 (verify each): Semgrep may prefix rule IDs with the local config file's path, which would make finding IDs depend on where the rules live, so normalise rule IDs. Semgrep may print "requires login" in place of matched lines, so prefer reading the snippet from the file by region. The scanned repo can carry scanner suppressions (ARCHITECTURE §12.10).
- Renderers (1.10, 2.7) must escape `location.path`: odd characters are allowed on purpose (D22). The code-window reader (M2) must re-check that paths stay inside the root after resolving symlinks.
- `minimatch` is overridden to 11.0.5 for GHSA-g3hv-75wg-m249 (D15). Remove the override when eslint >= 10.15.0 and typescript-eslint >= 8.73.0 pass the 14-day rule.
- Semgrep may not run natively on Windows; task 1.3 may need WSL or Docker (ARCHITECTURE §12.3).
- Semgrep registry rule licensing for a hosted service is undecided (ARCHITECTURE §12.1).
- Verify in M2: `fallbacks` with `messages.parse` in SDK 1.6.0, and which JSON Schema constraints structured outputs enforce.
- The CI deploy jobs have not run yet (no token). Their first run will show whether `vercel deploy --json` output parses as expected.

## Jagrat must do

- **Vercel token:** create one at vercel.com/account/tokens (scope: Jagrat Arora's projects) and add it as the `VERCEL_TOKEN` repo secret.
- **Anthropic API key** (from task 2.9; set a spend limit in the Console). **GitHub App registration** (task 4.1).
- **Temporal** (Cloud, or `temporal server start-dev`) and **Postgres** (a Neon project or branch) for M4.
- **Docker Desktop** 4.98.0 is installed; open it once and accept its terms (M6 sandbox tests).
- **Semgrep for local dev (task 1.3):** 1.184.0 via pip, WSL or Docker (gitleaks and OSV-Scanner are installed).

## Last verified commands (2026-11-24, Windows 11, Node 24.22.1, npm 12.2.1)

- `npm ci`, then `npm run check`: pass locally (format, lint, typecheck, build, 223 tests in 13 files).
