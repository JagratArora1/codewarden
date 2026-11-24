# Captured scanner output (test fixture)

Real output of the pinned scanners on `../vulnerable-app`, written by `npm run fixtures:capture`
(`src/test-support/capture-scanner-output.ts`). The commands are the adapters' own
(`semgrepCommand()`, `gitleaksCommand()`, `osvScannerCommand()`), so the files show what the
production flags produce. `capture.json` records the date, platform, scanner versions, working
directory, arguments and environment variables of every run.

| File | Scanner | Notes |
| --- | --- | --- |
| `semgrep.sarif` | Semgrep 1.184.0, codewarden's rules (`packages/core/rules/semgrep/`) | 4 results |
| `gitleaks.sarif` | gitleaks 8.30.1, `dir` mode | 1 result; the token is replaced by a placeholder |
| `gitleaks-redacted.sarif` | gitleaks 8.30.1, `dir --redact` | 1 result; snippet is `REDACTED` |
| `osv-scanner.sarif` | OSV-Scanner 2.7.0, `scan source -r` | one result per advisory on lodash 4.17.20 |
| `osv-scanner.json` | OSV-Scanner 2.7.0, `--format json` | same scan, JSON format |

## How the files were changed after capture

Three changes, all made by the capture script, which refuses to write a file in which the token
or a path of the capturing machine survives:

1. The planted token became `__CODEWARDEN_FIXTURE_SECRET__`. Tests put it back in memory with
   `withFixtureSecret()`.
2. The absolute path of the fixture on the capturing machine became `C:/scan-root` (the capture
   ran on Windows), so tests read these files with the root `C:\scan-root`.
3. Carriage returns were dropped (Semgrep on Windows ends lines with CRLF; the repo stores LF).
   They only ever appear in JSON whitespace, never inside a JSON string.

## Re-capturing

Install the scanners (docs/SETUP.md), then from the repo root:

```sh
CODEWARDEN_SEMGREP_BIN=<path to semgrep> CODEWARDEN_GITLEAKS_BIN=<path to gitleaks> \
CODEWARDEN_OSV_SCANNER_BIN=<path to osv-scanner> npm run fixtures:capture
```

OSV-Scanner queries the public OSV database, so its results depend on the day of the capture
(2026-11-24 for the committed files). The row order of the "Fixed Versions" table inside its
SARIF help text also varies between runs, so a re-capture can change that file without any
real difference. Semgrep ran natively on Windows from a Python 3.15
virtual environment with two deviations from Semgrep's pinned dependencies: `ruamel.yaml.clib`
(an optional C speed-up with no Python 3.15 wheel) was left out, and `pywin32` 312 replaced 311
(no Python 3.15 wheel for 311). See docs/SETUP.md.

## What these files showed (inputs to tasks 1.4 to 1.6)

- Semgrep writes Windows paths with backslashes (`src\server.js`) and an undeclared
  `%SRCROOT%` base. `fingerprints.matchBasedId/v1` is the string `requires login`, but
  `region.snippet.text` holds the real matched line.
- Semgrep's SARIF carries only the SARIF level: rule severity `CRITICAL` and `ERROR` became
  `error`, `LOW` became `note`. The rule's own label is not in the SARIF.
- Semgrep's `shortDescription` is `Semgrep Finding: <rule id>`; CWE and OWASP arrive as rule
  tags, OWASP with an `OWASP-` prefix (`OWASP-A03:2021 - Injection`).
- Semgrep limits targets to files git knows about ("Scan was limited to files tracked by git"),
  so the gitignored credentials file was not scanned by Semgrep.
- gitleaks' SARIF says `semanticVersion: v8.0.0` although the binary is 8.30.1, so provenance
  must come from the runner, not the SARIF. Results have no `level`.
- gitleaks `dir` scanned the gitignored credentials file. Its `startColumn` is one higher than
  the token's real column (33, not 32) while `endColumn` (72) is a correct exclusive end, so
  redaction must find the match in the line rather than trust the columns.
- OSV-Scanner's SARIF uses absolute `file://` URIs, no region (whole lockfile), level `warning`
  for every result, the CVE as the rule ID with the GHSA ID in `deprecatedIds`, and a
  `security-severity` rule property. Fixed versions appear only in prose. The JSON format has
  structured `affected[].ranges[].events[].fixed` versions, `groups[].max_severity` (a CVSS
  score) and `database_specific.severity` (`MODERATE`, `HIGH`).
