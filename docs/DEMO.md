# Demo video (v0.1): script and setup

A 2 to 3 minute screen recording for the README (PLAN 8.7). It shows only what v0.1 really does:
scan-only reviews (no API key yet, D38), the sandbox, the MCP server and the eval harness without
numbers. PLAN's original script (model verdicts, suggested fixes, an eval table) waits for an API
key and labels; swap those scenes in when they exist.

The demo PR lives in the private throwaway repo `codewarden-e2e`, never in meetai (public) or
ai-saas-platform (private code you may not want on video).

## Before recording (about 10 minutes)

1. Start the stack: `npm run trial:start`, then the three commands it prints, each in its own
   terminal. Check with `npm run trial:health`: every line `OK`.
2. Open the demo PR: Claude prepares branch `demo/search-endpoint` in `codewarden-e2e` with a
   SQL query built from `req.query`, a path read from `req.params`, a hard-coded token and an old
   `lodash`. Open the PR and wait for codewarden's check run (about 5 minutes on the PC).
3. For the MCP scene, register the server once (user scope; paths are this PC's):

   ```bash
   claude mcp add --scope user --env "CODEWARDEN_MCP_ALLOWED_ROOTS=C:\Users\hp\Downloads\Personal\codewarden-trial" --env CODEWARDEN_SANDBOX=docker --transport stdio codewarden -- node "C:\Users\hp\Downloads\Personal\codewarden\packages\mcp-server\dist\bin.js"
   ```

   Run `npm run build` first. Remove it afterwards with `claude mcp remove codewarden` if wanted.

4. Close other windows; set the terminal font large; hide the browser's bookmarks bar.

## Script

| Time | Show                                                                                                                                                            | Say (roughly)                                                                                                                                                       |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0:00 | The README's first screen                                                                                                                                       | "Security scanners flood pull requests with noise, so teams stop reading them. codewarden runs three scanners in a sandbox and posts one review a team can act on." |
| 0:20 | The demo PR's **Checks** tab, then **Files changed** with the inline comments                                                                                   | "Semgrep, gitleaks and OSV-Scanner ran in a locked-down container. Every finding is on a line this PR changed, redacted, with its rule, CWE and severity."          |
| 0:50 | Push a commit that parameterises the query and removes the token; the new check run                                                                             | "The fix is a normal push. The next run is clean, and nothing is posted twice: every comment carries a marker, so retries never duplicate."                         |
| 1:15 | A terminal: `npm run dev:cli -- scan change.diff --root <repo> --no-triage`, then Claude Code asking the `codewarden` MCP server to `scan_diff` the same change | "The same pipeline is a CLI and an MCP server. The MCP server only scans inside allowed roots, checked by realpath, and marks everything it returns as untrusted."  |
| 1:45 | `docs/ARCHITECTURE.md` §8 (threat model) and the CI `sandbox` job                                                                                               | "Scanned code is hostile by default: no network, read-only, no capabilities, CPU, memory and PID limits. CI proves each property against a hostile repository."     |
| 2:10 | `npm run eval:gate` passing, and the eval report section of the README                                                                                          | "The eval harness has 348 captured findings from OWASP Juice Shop, NodeGoat and hand-made diffs, including prompt-injection twins. Numbers come after labelling."   |
| 2:30 | The repo link                                                                                                                                                   | "Code, decisions and threat model are in the repo."                                                                                                                 |

Keep claims to what the screen shows. Don't mention numbers that haven't been measured.

## After recording

Upload the video (unlisted is fine), then add its link to the README's first section and tick
PLAN 8.7.
