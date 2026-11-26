# Security policy

codewarden reviews untrusted code and holds GitHub App credentials, so a flaw in it can expose the
repositories it reviews. Please report one privately, as described below, and not in a public
issue, pull request or discussion.

codewarden is a personal project maintained by Jagrat Arora. Reports are handled on a best-effort
basis.

## Supported versions

| Version                   | Supported |
| ------------------------- | --------- |
| 0.1.x (the `main` branch) | Yes       |
| Anything older than 0.1.0 | No        |

## Reporting a vulnerability

Use GitHub's private vulnerability reporting. The steps below were checked against GitHub's docs
("Privately reporting a security vulnerability") on 2026-11-26:

1. Open the repository's main page on GitHub.
2. Click the **Security and quality** tab (if it isn't shown, open the **⋯** menu and choose it).
3. Click **Report a vulnerability**.
4. Fill in the form: a summary, the details, a proof of concept and the impact. Name the
   commit or version you tested, the component (see "Scope") and how codewarden was run: the
   CLI, the GitHub App's receiver and worker, or the MCP server.
5. Click **Submit report**.

The report is private: the public can't see it.

If there is no **Report a vulnerability** button, private reporting isn't enabled for the
repository. Then open an issue that says only that you have a security report and asks for a
private contact, with no details of the vulnerability, and wait for an answer.

Please:

- Test against your own installation and your own repositories, never against repositories or
  App installations that aren't yours.
- Never include real secrets, tokens or other people's code in a report. If a proof of concept
  needs a secret, use a fake one.
- Give the maintainer a reasonable time to fix the issue before you disclose it publicly.

## Scope

In scope: the code in this repository and the images it builds.

| Component                                                            | Examples of vulnerabilities                                                                                                                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhook receiver (`apps/github-app`)                                 | Accepting a delivery without a valid signature; replaying a delivery into a second review; getting past the rate limit                                                          |
| Worker and checkout (`apps/worker`)                                  | Scanned repository content that runs code, follows a symlink out of the checkout or writes outside the workspace; an installation token that leaks                              |
| Scanner sandbox (`docker/scanners.Dockerfile`, core's Docker runner) | Scanned code or scanner output reaching the network, writing outside `/tmp`, escaping the resource limits or reaching the host                                                  |
| Redaction (`packages/core`)                                          | A secret found in the scanned code reaching the model, the logs, GitHub or the database unredacted                                                                              |
| Triage policy and rendering                                          | Text in the scanned code, PR or scanner output that makes a secret or scanner-critical finding disappear, or puts raw HTML, links, images or live `@mentions` into a PR comment |
| Review markers                                                       | A PR author silencing findings by writing codewarden's hidden markers                                                                                                           |
| Audit log and stores (`packages/db`)                                 | Changing or deleting audit rows through the application's role                                                                                                                  |
| CLI (`packages/cli`) and MCP server (`packages/mcp-server`)          | Scanning outside the allowed roots; secrets in any output format                                                                                                                |
| Configuration and logs                                               | A secret value printed in a log line, an error message, `npm run trial:health` or `npm run setup:app`                                                                           |

Out of scope:

- Vulnerabilities in Semgrep, gitleaks, OSV-Scanner, Docker, Temporal, Postgres, GitHub, Vercel
  or the Claude API themselves. Report those to their maintainers. A way codewarden's use of them
  makes a flaw exploitable is in scope.
- The deliberately vulnerable test data: `packages/core/src/fixtures/` and
  `evals/dataset/diffs/`. They contain vulnerable code on purpose.
- Triage accuracy: a missed finding or a false positive is a quality issue, measured by the eval
  harness, unless an attacker can cause it on purpose (see "Triage policy and rendering").
- The documented limits of the v0.1 trial setup (DECISIONS D37): reviews run on Jagrat's PC, and
  webhooks are relayed through a smee.io channel, whose URL exposes delivery metadata to anyone
  who holds it (but can't be used to forge a delivery).
- Reports that need physical access to the maintainer's machine or a compromised GitHub
  account, social engineering, and volumetric denial of service.

## Security properties codewarden claims

Each property is described, with the threat it answers, in
[ARCHITECTURE §8](docs/ARCHITECTURE.md#8-security-and-threat-model): §8.1 assets, §8.2 threats
and mitigations, §8.3 data handling and §8.4 secret redaction. A way to break one of them is a
vulnerability.

1. **Webhooks are verified before they are parsed.** HMAC-SHA256 over the raw body with a
   constant-time comparison; a missing or wrong signature gets 401 and an audit row; deliveries
   are deduped on their delivery ID, and review workflow IDs are idempotent (§8.2).
2. **Scanned code is never executed, built or installed.** The scanners only read it. The
   checkout ignores the host's git configuration and runs no hooks, LFS or submodules, writes
   symlinks as plain files, and checks file and byte limits before writing anything (§8.2,
   DECISIONS D51).
3. **Production scanning runs in the Docker sandbox:** no network, a read-only root and source
   mount, a `noexec` `/tmp`, a non-root user, no capabilities, `no-new-privileges`, and PID, CPU,
   memory, time and output limits. The CI `sandbox` job proves these against the built image,
   including a hostile repository (§8.2, D43, D57). The worker refuses unsandboxed scanning when
   `NODE_ENV=production`.
4. **Secrets are redacted before text leaves the scanner:** gitleaks matches plus generic
   detectors, applied before any text reaches the model, the logs, GitHub or the database; only
   redacted matches are stored (§8.4, D31).
5. **The triage model has no tools and can't act.** Its output is schema-validated, untrusted
   content is enveloped and declared as data, and a deterministic policy means the model can
   never dismiss a secret or a scanner-critical finding (§8.2, D6, D33, D34).
6. **Model text is made safe before it is shown:** no raw HTML, no links or images, neutralised
   `@mentions` and `#references`, and length caps (§8.2, D45).
7. **Least privilege on GitHub:** the App asks for contents read, pull requests write and checks
   write only (plus the mandatory metadata read). Installation tokens are scoped to one
   installation, and the one used for the fetch never enters the sandbox (§8.2).
8. **An append-only audit log** for every externally visible action: database triggers reject
   updates, deletes and truncation for every role (§8.2, D49, D55).
9. **Bounded cost and volume:** reviews per installation per hour, a daily spend budget, and a
   finding cap and spend cap per pull request (§8.2, D55).
10. **No secret in logs or errors:** logs carry IDs, counts, models, tokens, cost and latency
    only, with pino redaction as a backstop; configuration errors name variables, never their
    values (§8.2).
11. **A careful supply chain:** exact version pins, a 14-day minimum age for every dependency,
    scanner, image and Action, install scripts disabled, a committed lockfile, and pinned
    digests for the scanner image's base images (§8.2, D15, D57).

Code sent to the Claude API is subject to Anthropic's data-retention terms for the account in
use; codewarden itself stores finding metadata and short redacted snippets, not source code
(§8.3).
