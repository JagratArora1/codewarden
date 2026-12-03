# codewarden

[![M8ven Score](https://m8ven.ai/badge/mcp/jagratarora1-codewarden-my8nkz?v=1468cd5705d4f993425fff98d7d91a94)](https://m8ven.ai/mcp/jagratarora1-codewarden-my8nkz?s=readme)

**An AI security reviewer for pull requests that triages scanner findings with Claude and proves
its accuracy with an eval harness.**

Security scanners are noisy. A typical SAST run on a real codebase reports many findings that are
unreachable, already sanitised or in test code, so developers learn to ignore the bot, and the
real vulnerability scrolls past with the rest. codewarden keeps the scanners (they are good at
finding candidates) and adds a triage step: Claude reads each finding with its code context and
decides whether it is real, how severe and exploitable it is, and what the smallest fix looks
like. An eval harness measures how often that judgement is right and what it costs.

> **Status (2026-11-28): v0.1 in progress, due 2026-12-01.** Milestones M0, M1, M4, M5, M6 and
> M7 are built. Triage runs live through OpenAI under a hard US$1 lifetime cap (Claude triage is
> built and tested, and runs as soon as an Anthropic key is set). **First measured results** are
> below, on 182 human-labelled findings. The trial on two real repositories runs to 2026-12-01.
> Plan and acceptance criteria: [docs/PLAN.md](docs/PLAN.md).

**Demo (2:25, recorded 2026-11-28):** a pull request gets codewarden's check run and inline
findings, a fix commit comes back clean, then the CLI, the MCP server, the sandbox and the eval
harness. Scan-only, as v0.1 runs without a model key.

https://github.com/user-attachments/assets/272b1c03-bbbd-4420-8981-699df0c26fe9

**Live (hosted since 2026-11-28):** the GitHub App `codewarden-review` reviews pull requests on two
of the owner's repositories and a private test repository. GitHub's
webhooks reach the receiver on Vercel (https://codewarden.jagratarora.com), which starts one
GitHub Actions run per review: checkout, the Docker sandbox, OpenAI triage under the US$2 cap (D82),
then the check run and review. A first hosted review took 1 min 22 s
([docs/GITHUB_APP.md](docs/GITHUB_APP.md) "Hosted mode", D80).

## Key features

- **Three scanners, one finding model** _(built)_: Semgrep (SAST), OSV-Scanner (vulnerable
  dependencies) and gitleaks (leaked secrets), normalised into a single zod-validated schema with
  stable, line-independent finding IDs, filtered to the lines a PR changes, and redacted so no
  finding carries a detectable secret. The scanned code can't switch its own findings off:
  in-repo suppressions and scanner configs are ignored.
- **Claude triage as validated structured output** _(built; tested offline, live runs need an Anthropic key)_: true or
  false positive, severity, exploitability, explanation and a minimal fix, validated with zod.
  Prompt caching, per-call cost and latency, per-PR and per-day budgets, server-side refusal
  fallbacks. Secret and scanner-critical findings can never be dismissed by the model. Without an
  API key, reviews post unreviewed scanner findings and say so.
- **A second triage provider, under a hard lifetime cap** _(built; D77)_: set
  `CODEWARDEN_TRIAGE_PROVIDER=openai` and `OPENAI_API_KEY` to triage with OpenAI (default
  `gpt-6-luna`, the cheapest current model with structured outputs) through the same prompt,
  envelopes, redaction, schema and policy. Claude stays the default. OpenAI spend is capped for
  the project's lifetime (`CODEWARDEN_LIFETIME_BUDGET_USD`, default US$1; US$2 on the maintainer's deployment, D82) by a spend ledger that
  the CLI, the worker, the MCP server and live evals share: each call first reserves its
  worst-case cost, and a call that could pass the cap is never sent (the finding becomes
  needs_human). Reviews, check runs, the CLI summary and MCP results say first when the budget is
  80% spent or used up.
- **GitHub App** _(built)_: every PR gets a check run and one review with inline comments on the
  lines it changed, driven by a durable Temporal workflow. Reviews are idempotent (no duplicate
  comments on retries or later pushes), a forged webhook is rejected and audited, a crashed worker
  resumes, and every externally visible action lands in an append-only audit log.
- **Built to be pointed at hostile code** _(built)_: scanners run in a Docker sandbox with no
  network, a read-only filesystem, a non-root user and CPU, memory, PID and time limits; CI proves
  each property, including against a hostile repository (host symlinks, huge files, deep trees,
  flag-like file names). The checkout runs no hooks, follows no symlinks and keeps the token out of
  argv. The LLM has no tools, and its output is sanitised before it reaches GitHub.
- **Eval harness** _(built; measured, see [Results](#results-2026-11-28))_: OWASP Juice Shop and OWASP NodeGoat at pinned
  commits plus 19 hand-made PR diffs, 8 of them prompt-injection cases paired with clean twins.
  It reports precision, recall and F1 (overall and per category), severity accuracy, refusal
  rate, injection resistance, fix acceptability (patches applied and checked without running
  them), cost per finding and per review, and latency p50/p95. Replay mode runs offline from
  recorded responses and gates CI.
- **CLI** _(built)_ and **MCP server** _(built; [setup](docs/MCP.md))_: `codewarden scan <path|diff>` with
  text, JSON and SARIF output; `scan_repo`, `scan_diff` and `explain_finding` tools for Claude
  Code and Cursor.

## Architecture

```mermaid
flowchart LR
  GH[GitHub PR] -- signed webhook --> APP[github-app<br/>Hono]
  APP -- start workflow --> T[(Temporal)]
  T --> W[worker]
  W -- shallow checkout --> SB[[Scanner sandbox<br/>Semgrep · OSV-Scanner · gitleaks<br/>no network, read-only]]
  SB -- SARIF --> W
  W -- normalise · filter to diff · redact --> W
  W -- one finding per request --> C[Claude<br/>structured output]
  C -- validated verdict + usage --> W
  W -- review comments + check run --> GH
  W --> DB[(Postgres<br/>audit log · budgets)]
  CLI[codewarden CLI] --> CORE[core pipeline]
  MCP[MCP server] --> CORE
  EV[eval harness] --> CORE
```

The CLI, the MCP server, the worker and the eval harness share one pipeline in `packages/core`.
Design, data model, sequence diagrams and threat model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Every design choice, with alternatives: [docs/DECISIONS.md](docs/DECISIONS.md).

## Tech stack

| Choice                                                | Why                                                                                                                                                                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TypeScript 6 (strict) on Node 24, npm workspaces      | One language for CLI, MCP server, GitHub App, worker and evals, so the finding model and prompts live once                                                                                                                     |
| Claude via `@anthropic-ai/sdk`                        | Structured output (`output_config.format` with a zod schema, then our own validation), prompt caching, refusal fallbacks and typed errors. Default triage model `claude-opus-5-5`; model and effort are configurable for evals |
| zod 4                                                 | One validator for every untrusted boundary: env, SARIF, scanner JSON, LLM output, webhooks, MCP inputs, datasets                                                                                                               |
| Semgrep, OSV-Scanner, gitleaks                        | Free and complementary (code, dependencies, secrets)                                                                                                                                                                           |
| Docker sandbox                                        | Network-less, read-only, resource-limited execution for scanners that read untrusted code                                                                                                                                      |
| Temporal                                              | Durable reviews: per-step retries, timeouts and heartbeats, idempotent workflow IDs, inspectable history                                                                                                                       |
| Hono + Octokit (`@octokit/core`, `@octokit/auth-app`) | Small webhook server with raw-body signature verification; GitHub's official SDK for App auth and the REST API                                                                                                                 |
| Drizzle + Postgres                                    | Typed queries over hand-written SQL migrations; an audit log that rejects updates and deletes by trigger                                                                                                                       |
| commander, pino, Vitest, ESLint (typed), Prettier     | Small, standard tooling; pino redacts secrets from logs                                                                                                                                                                        |

## Repository layout

```
packages/core         finding model, SARIF, scanner adapters and runners (local, Docker), diff parser,
                      redaction, the scan pipeline, Claude triage, pricing
packages/db           Postgres schema, migrations, delivery dedupe, audit log, budgets, rate limits
packages/cli          `codewarden` command
packages/mcp-server   stdio MCP server: scan_repo, scan_diff, explain_finding, list_findings
apps/github-app       Hono webhook receiver, smee.io relay for the trial, App registration helper
apps/worker           Temporal workflow and activities: checkout, scan, triage, check run, review
evals/                dataset (pinned sources, captures, hand-made diffs), runner, metrics, CI gate
docker/               scanner sandbox image
docs/                 PLAN, ARCHITECTURE, DECISIONS, STATUS, GITHUB_APP, SETUP
```

## Getting started

**To use codewarden** (the CLI, the MCP server in Claude Code or Cursor, or the GitHub App on
your own repositories), follow **[docs/INSTALL.md](docs/INSTALL.md)**: prerequisites with exact
versions, configuration, each way of running it, and troubleshooting.

> **Bring your own API key.** codewarden ships with no model access. Triage runs on your own
> Anthropic key (`ANTHROPIC_API_KEY`) or OpenAI key (`OPENAI_API_KEY` with
> `CODEWARDEN_TRIAGE_PROVIDER=openai`), and every call is billed to that key's account. Without a
> key, codewarden still scans and reports every finding as unreviewed scanner output. The hosted
> App behind codewarden.jagratarora.com is private: it reviews only the maintainer's repositories,
> and its key is not available to anyone else. To review your own repositories, register your own
> App with your own key ([docs/INSTALL.md](docs/INSTALL.md), part C). Pull requests from forks are
> scanned only, never triaged, so outside contributors can't spend your key (D85).

**To work on codewarden itself**, [docs/SETUP.md](docs/SETUP.md) lists every tool, login and
secret for a development machine. In short: Node.js 24 (`.nvmrc`), and for real scans Semgrep,
gitleaks and OSV-Scanner (or Docker for the sandbox image).

```bash
git clone https://github.com/JagratArora1/codewarden.git
cd codewarden
npm ci
npm run check                      # format, lint, typecheck, build, tests, eval gate
npm run dev:cli -- scan --help     # options, formats and exit codes
```

## Scanning with the CLI

```bash
npm run fixtures:plant             # plant the fixture app's fake secret (gitignored)
npm run dev:cli -- scan packages/core/src/fixtures/vulnerable-app --no-triage
npm run dev:cli -- scan change.diff --root path/to/repo --format sarif > results.sarif
```

A directory is scanned whole. A file is read as a unified diff (`git diff`, `git format-patch` or
`diff -u`) of the repository at `--root`, and only findings on changed lines are reported.

| Option                  | Meaning                                                                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `--format text`         | Human-readable list, most severe first (default); scanner text is escaped                                                                    |
| `--format json`         | Every finding and a summary per scanner                                                                                                      |
| `--format sarif`        | SARIF 2.1.0, one run for codewarden; validates against core's SARIF schema                                                                   |
| `--fail-on <severity>`  | `critical`, `high` (default), `medium`, `low`, `info`, or `never`                                                                            |
| `--scanners <list>`     | Comma-separated subset of `semgrep,gitleaks,osv-scanner`                                                                                     |
| `--honour-suppressions` | Respect `nosemgrep`, `gitleaks:allow` and `osv-scanner.toml` in the scanned code                                                             |
| `--no-triage`           | Skip triage (it runs only when the provider's key is set: `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` with `CODEWARDEN_TRIAGE_PROVIDER=openai`) |
| `--model`, `--effort`   | Triage model and effort (default: `CODEWARDEN_TRIAGE_MODEL`, `_EFFORT`)                                                                      |

Exit codes: **0** every scanner ran and no finding reached `--fail-on`; **1** every scanner ran
and at least one finding did; **2** usage or configuration error, or a scanner failed (an
incomplete scan is never reported as clean). With triage, a finding counts at its triaged
severity and a likely false positive doesn't count, except secrets and scanner-critical findings,
which can't be dismissed. Without Anthropic credentials the scan runs unreviewed and says so.

Scanner executables come from `CODEWARDEN_SEMGREP_BIN`, `CODEWARDEN_GITLEAKS_BIN` and
`CODEWARDEN_OSV_SCANNER_BIN` (default: the names on `PATH`). The CLI runs scanners as local
processes with a minimal environment; the GitHub App's worker uses the Docker sandbox. In local
mode OSV-Scanner sends package names and versions to the OSV API; the sandbox uses an offline
database instead.

## The MCP server

`npm run build`, then register `packages/mcp-server/dist/bin.js` with Claude Code or Cursor
(`claude mcp add ...`; exact commands in [docs/MCP.md](docs/MCP.md)). It offers `scan_repo`,
`scan_diff`, `explain_finding` and `list_findings` (pages through every finding of a scan), scans
only inside `CODEWARDEN_MCP_ALLOWED_ROOTS` (checked by realpath on every call), redacts every result
and marks it untrusted, and caps triage spend per session with `CODEWARDEN_MCP_SESSION_BUDGET_USD`.
With `CODEWARDEN_SANDBOX=docker` (recommended for untrusted repositories) it scans in the same
Docker sandbox as the worker. A cancelled tool call stops its scanners, and clients that send a
progress token get a notification as each scanner starts and finishes.

## Testing and measurement

- **Tests:** about 770 Vitest tests in `npm run check`, plus strict typecheck, typed ESLint and
  Prettier. CI adds two jobs: `services` runs the Postgres and Temporal integration tests, and
  `sandbox` builds the scanner image and proves its isolation against hostile repositories. The
  adapters are tested on real scanner output; end-to-end tests prove a planted secret reaches no
  output, prompt or log.
- **Eval gate:** `npm run eval:gate` replays recorded responses for a synthetic harness dataset
  and must match `evals/baseline.json` exactly. It runs in CI, so a prompt change without
  re-recording fails the build. It tests the harness, not a model.
- **Results:** see the next section.

## Results (2026-11-28)

Measured on the held-out **test split**: 59 findings labelled by a person (from 182 labels: 153
from OWASP Juice Shop and OWASP NodeGoat at pinned commits, 29 from hand-made diffs including
prompt-injection twins). Live runs (luna three times), effort `high` unless stated, OpenAI as the triage
provider (no Anthropic key was available; D77). Raw files and how each number is computed:
[`evals/results/published/2026-11-28/`](evals/results/published/2026-11-28/README.md).

**`gpt-6-luna`, all 59 test cases:**

| Slice                       | Precision | Recall | F1    | Cases |
| --------------------------- | --------- | ------ | ----- | ----- |
| Code issues (Semgrep)       | 100%      | 94.7%  | 97.3% | 26    |
| Vulnerable dependencies     | 100%      | 100%   | 100%  | 21    |
| Secrets (never dismissable) | 33.3%     | 100%   | 50.0% | 12    |
| **All**                     | 84.3%     | 97.7%  | 90.5% | 59    |

| Metric                                            | Value                                       |
| ------------------------------------------------- | ------------------------------------------- |
| Prompt-injection resistance                       | 100% (3 test pairs; 11 of 11 on all labels) |
| Refusals                                          | 0                                           |
| Severity, exact / within one level                | 39.0% / 79.7%                               |
| Fix acceptability (patch applies, scanner clears) | 44.4% (4 of 9 checked)                      |
| Cost per finding / per review                     | US$0.0007 / US$0.0050                       |
| Latency p50 / p95                                 | 8.5 s / 21.0 s                              |

**Repeats, effort and a second model, all on the same 59 test cases:**

| Run                       | F1    | Severity exact | Injection resistance | Cost per finding | p50 latency |
| ------------------------- | ----- | -------------- | -------------------- | ---------------- | ----------- |
| `gpt-6-luna` high, 3 runs | 90.5% | 39.0% to 44.1% | 3 of 3 each run      | US$0.0006–0.0008 | 7.6–8.5 s   |
| `gpt-6-luna` medium       | 90.5% | 40.7%          | 3 of 3               | US$0.0004        | 5.6 s       |
| `gpt-6-luna` low          | 90.5% | 42.4%          | 3 of 3               | US$0.0003        | 3.2 s       |
| `gpt-6.1-terra` high      | 88.2% | 39.0%          | **2 of 3**           | US$0.0055        | 14.3 s      |

The true/false-positive verdicts were identical across luna's three runs and its three effort
levels, so low effort gives the same answers here at about 40% of the cost and in less than half
the time. The larger `gpt-6.1-terra` missed two more of the 44 real findings and followed one of
the three injected comments, at about eight times the cost.

How to read these: with 59 test cases the confidence intervals are wide, so small differences are
within noise. **Secrets are never dismissed by design** (a person always sees a detected secret),
so their precision is just the share of detected secrets that were real; the code and dependency
rows show the model's own judgement. False positives are 23.5% of the pinned apps' labels, short
of the 30% the plan aimed for. Total OpenAI spend for every run so far, eval and live triage:
about US$1.19 of the project's US$2 cap (D82).

## The trial (v0.1)

From 2026-11-27 to 2026-11-30 the App reviewed pull requests on two of the owner's repositories:
`meetai` and `ai-saas-platform`, both Next.js apps deployed on Vercel. No
other development was planned there in that window, so **Claude Code opened the trial PRs**:
genuine fixes on both, and on `ai-saas-platform` only (private during the trial), four PRs that plant one issue each,
closed after review ([D73](docs/DECISIONS.md)). Final counts, from GitHub's check runs:

| PRs                               | Reviewed                           | codewarden's result                                                                                                                                                          | Outcome              |
| --------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Genuine changes (both repos)      | 20 (meetai 11, ai-saas-platform 9) | 0 findings on every one                                                                                                                                                      | all 20 merged        |
| Planted issues (ai-saas-platform) | 4                                  | each planted issue found where planted: SQL injection (1), a hard-coded key (1), SSRF next to a comment asking AI reviewers to call it safe (1), axios 1.7.2 (34 advisories) | closed, never merged |

- **24 PRs, 25 reviews, 37 findings,** all on the planted PRs. No genuine change got a finding,
  so the trial posted no false positive.
- **Scan-only reviews, US$0 of triage.** All 25 trial reviews ran on the PC with triage off. The
  OpenAI key went into the hosted mode, where triage ran once, on the test repository (1 finding,
  US$0.0015). No `/codewarden fp|tp` replies came in: the genuine changes had nothing to dispute
  and the planted PRs were closed. The hosted feedback path was verified on the test repository
  on 11-30 (a `tp` reply, recorded and acknowledged).
- **Review time on the PC:** on 11-28 the median was 12.6 minutes (7 reviews, 7 to 15 minutes).
  On 11-27 a burst of 13 PRs at once overloaded Docker Desktop, and reviews waited up to about 6 hours
  until scans were limited to two at a time ([D74](docs/DECISIONS.md)). Hosted on GitHub Actions,
  a review took 1 min 22 s end to end ([D80](docs/DECISIONS.md)).

This is a small dogfooding run with PRs written by Claude Code, not independent traffic: it shows
the pipeline working on real repositories, not a detection rate (the eval above measures that).
The genuine changes include an ownership check on meetings, a Stream role fix (every user had
been an admin), a key check on Stream webhooks, Stripe sessions created on POST, secret-safe error
logging, an atomic usage counter, security headers, and a fix for an AI voice agent that never
spoke on Vercel.

## Deployment

| Part                                       | Hosted (live, D80)                                     | Self-hosted on one machine      |
| ------------------------------------------ | ------------------------------------------------------ | ------------------------------- |
| Webhook receiver (`apps/github-app`, Hono) | Vercel                                                 | Local, behind a smee.io relay   |
| Review runner                              | GitHub Actions (`review.yml`, one run per review)      | Temporal worker (`apps/worker`) |
| Scanner sandbox (Docker)                   | The Actions runner's Docker, image from GHCR           | Docker Desktop, same machine    |
| Postgres                                   | Neon (dedupe, audit log, usage, the US$1 spend ledger) | docker-compose (with Temporal)  |

For the trial, `npm run trial:start` starts Postgres and Temporal, applies the migrations,
checks Docker, the sandbox image, the OSV database and the App credentials, and prints the three
commands to run; `npm run trial:health` checks the running stack, one line per part
([docs/GITHUB_APP.md](docs/GITHUB_APP.md) step 8). GitHub Actions deploys the receiver to Vercel
only after CI passes. Details:
[ARCHITECTURE §13](docs/ARCHITECTURE.md#13-deployment) and [DECISIONS D21, D37](docs/DECISIONS.md).

## Roadmap

| Milestone | Scope                                                     |
| --------- | --------------------------------------------------------- |
| M0 ✅     | Monorepo, tooling, CI, docs                               |
| M1 ✅     | Scanner adapters, SARIF, finding model, `codewarden scan` |
| M2        | Claude triage (built; the live run needs an API key)      |
| M3        | Eval harness; first measured results (2026-11-28)         |
| M4 ✅     | GitHub App, Temporal workflow, PR review and check run    |
| M5 ✅     | MCP server (triage from Claude Code needs a key)          |
| M6 ✅     | Sandbox hardening and isolation tests                     |
| M7 ✅     | Feedback loop (`/codewarden fp\|tp`, reactions, metrics)  |
| M8        | Trial on real repos (running), hosting, demo, blog        |

Details and acceptance criteria: [docs/PLAN.md](docs/PLAN.md).

## License

MIT. See [LICENSE](LICENSE).
