# codewarden

**An AI security reviewer for pull requests that triages scanner findings with Claude and proves
its accuracy with an eval harness.**

Security scanners are noisy. A typical SAST run on a real codebase reports many findings that are
unreachable, already sanitised or in test code, so developers learn to ignore the bot, and the
real vulnerability scrolls past with the rest. codewarden keeps the scanners (they are good at
finding candidates) and adds a triage step: Claude reads each finding with its code context and
decides whether it is real, how severe and exploitable it is, and what the smallest fix looks
like. An eval harness measures how often that judgement is right and what it costs.

> **Status: in development, milestone M0 complete.** The repo currently contains the scaffold,
> the design and the plan. Features below marked _(planned)_ do not exist yet; see
> [docs/PLAN.md](docs/PLAN.md).

**Live:** https://codewarden-theta.vercel.app, the GitHub App's webhook receiver. Today it serves
a health check (`/healthz`); webhooks answer 503 until the GitHub App is registered (M4), and PR
reviews are not live yet.

## Key features

- **Three scanners, one finding model** _(planned, M1)_: Semgrep (SAST), OSV-Scanner (vulnerable
  dependencies) and gitleaks (leaked secrets), normalised from SARIF into a single schema and
  filtered to the lines a PR changes.
- **Claude triage as validated structured output** _(planned, M2)_: true or false positive,
  severity, exploitability, explanation and a minimal fix, validated with zod. Prompt caching,
  per-call cost and latency tracking, and per-PR budget caps.
- **Eval harness** _(planned, M3)_: labelled findings from OWASP Juice Shop and OWASP NodeGoat
  (pinned commits) plus hand-made PR diffs, including prompt-injection cases. Reports precision,
  recall, F1, fix acceptability, refusal rate, cost per PR and latency, compared across models,
  effort levels and prompts. CI replays recorded responses, so it never makes paid calls.
- **GitHub App** _(planned, M4)_: reviews every PR with inline comments and a check run, driven by
  a durable Temporal workflow.
- **CLI and MCP server** _(planned, M1 and M5)_: `codewarden scan <path|diff>` locally, and
  `scan_repo`, `scan_diff`, `explain_finding` tools for Claude Code and Cursor.
- **Built to be pointed at hostile code** _(planned, M6)_: scanners run in a Docker sandbox with
  no network, a read-only filesystem and resource limits; the LLM has no tools; secrets are
  redacted before anything reaches the model; least-privilege App permissions; an audit log.

## Architecture

```mermaid
flowchart LR
  GH[GitHub PR] -- signed webhook --> APP[github-app<br/>Hono]
  APP -- start workflow --> T[(Temporal)]
  T --> W[worker]
  W -- checkout --> SB[[Scanner sandbox<br/>Semgrep · OSV-Scanner · gitleaks<br/>no network, read-only]]
  SB -- SARIF --> W
  W -- normalise · filter to diff · redact --> W
  W -- one finding per request --> C[Claude<br/>structured output]
  C -- validated verdict + usage --> W
  W -- review comments + check run --> GH
  W --> DB[(Postgres)]
  CLI[codewarden CLI] --> CORE[core pipeline]
  MCP[MCP server] --> CORE
  EV[eval harness] --> CORE
```

The CLI, the MCP server and the worker share one pipeline in `packages/core`. Full design,
data model, sequence diagrams and threat model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Tech stack

| Choice                                            | Why                                                                                                                                                                                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript 6 (strict) on Node 24, npm workspaces  | One language for CLI, MCP server, GitHub App and worker, so the finding model and prompts live once                                                                                                                                             |
| Claude via `@anthropic-ai/sdk`                    | Typed client with structured outputs (`messages.parse` + zod), prompt caching, the Batch API and typed errors. Default triage model `claude-opus-5-5`; every model and effort level is configurable so evals can compare cost against precision |
| zod 4                                             | One validator for every untrusted boundary: env, SARIF, LLM output, MCP inputs, datasets                                                                                                                                                        |
| Semgrep, OSV-Scanner, gitleaks                    | Free, complementary (code, dependencies, secrets), and all emit SARIF                                                                                                                                                                           |
| Docker sandbox                                    | Network-less, read-only, resource-limited execution for scanners that read untrusted code                                                                                                                                                       |
| Temporal _(M4)_                                   | Durable reviews: per-step retries and timeouts, idempotent workflow IDs, inspectable history                                                                                                                                                    |
| Hono (live receiver) + Octokit _(M4)_             | Small webhook server with raw-body signature verification; GitHub's official SDK                                                                                                                                                                |
| Drizzle + Postgres (Neon) _(M4)_                  | Typed SQL for installations, reviews, findings, feedback and the audit log                                                                                                                                                                      |
| MCP TypeScript SDK _(M5)_                         | The official way to expose tools to Claude Code and Cursor                                                                                                                                                                                      |
| commander, pino, Vitest, ESLint (typed), Prettier | Small, standard tooling; pino redacts secrets from logs                                                                                                                                                                                         |

Every choice, with alternatives and exact versions: [docs/DECISIONS.md](docs/DECISIONS.md).

## Repository layout

```
packages/core         config, logging; then finding model, SARIF, scanner adapters, redaction, triage
packages/cli          `codewarden` command (commander)
packages/mcp-server   MCP tool contract and scan-root allow-list; server in M5
apps/github-app       Hono webhook receiver (deployed on Vercel); review pipeline in M4
apps/worker           sandbox config guard; Temporal workflow in M4
evals/                metrics; dataset, runner, recordings and results from M3
docker/               scanner sandbox Dockerfile
docs/                 PLAN, ARCHITECTURE, DECISIONS, STATUS
```

## Prerequisites

Setting up a new computer? [docs/SETUP.md](docs/SETUP.md) lists every tool, login and secret to set up again, and what already lives on GitHub and Vercel.

- Node.js 24 (`.nvmrc` pins 24.22.1) and npm.
- For real scans from M1: gitleaks and OSV-Scanner (`go install`, Go 1.27) and Semgrep.
- For live triage and live evals from M2: an Anthropic API key (or an `ant auth login` profile).
- For the sandbox, local Postgres and Temporal: Docker Desktop. Not needed for `npm run check`.

## Getting started

These commands work today:

```bash
git clone https://github.com/JagratArora1/codewarden.git
cd codewarden
npm ci
npm run check                      # format, lint, typecheck, build, tests
npm run dev:cli -- --help          # CLI from source
npm run dev:cli -- scan --help     # `scan` is a placeholder until M1 (exits 2)
cp .env.example .env               # optional: configuration for later milestones
```

## Testing and measurement

- **Today:** 54 Vitest tests across all six packages (config validation, log redaction, CLI
  parsing, MCP tool schemas and path allow-list, webhook event filtering, webhook signature
  verification against GitHub's test vector, receiver routes, sandbox guard, and
  precision/recall/F1 maths), plus strict typecheck, typed ESLint and Prettier in CI.
- **Planned:** fixture-SARIF tests for every scanner adapter; mocked-client tests for triage;
  Temporal workflow tests; Docker integration tests proving the sandbox has no network and a
  read-only filesystem; and the eval harness, whose replay mode gates CI.
- **Results:** no eval numbers yet. Measured precision, recall, F1, fix acceptability, cost per
  PR and latency will be published here from M3, each linked to its raw results file.

## Deployment

| Part                                       | Runs on                                         | When                                     |
| ------------------------------------------ | ----------------------------------------------- | ---------------------------------------- |
| Webhook receiver (`apps/github-app`, Hono) | Vercel, one serverless function                 | Live: health check now, webhooks from M4 |
| Temporal worker (`apps/worker`)            | Container host (Fly.io or Railway, or a VM)     | M8                                       |
| Scanner sandbox (Docker)                   | Same host as the worker (needs a Docker daemon) | M8                                       |
| Temporal                                   | Temporal Cloud                                  | M8 (dev server locally from M4)          |
| Postgres                                   | Neon                                            | M4                                       |

- GitHub Actions deploys the receiver only after CI passes: a pull request gets a Vercel preview,
  and a push to `main` goes to production followed by a `/healthz` smoke check. Vercel's own Git
  integration is off, so nothing deploys twice.
- Vercel runs request/response functions only. The worker is a long-running Temporal worker and
  the sandbox needs Docker, so neither can run there.
- Details: [ARCHITECTURE §13](docs/ARCHITECTURE.md#13-deployment) and
  [DECISIONS D21](docs/DECISIONS.md).

## Roadmap

| Milestone | Scope                                                     |
| --------- | --------------------------------------------------------- |
| M0 ✅     | Monorepo, tooling, CI, docs                               |
| M1        | Scanner adapters, SARIF, finding model, `codewarden scan` |
| M2        | Claude triage: structured output, caching, cost tracking  |
| M3        | Eval dataset and harness; baseline numbers in this README |
| M4        | GitHub App, Temporal workflow, PR review and check run    |
| M5        | MCP server                                                |
| M6        | Sandbox hardening and isolation tests                     |
| M7        | Feedback loop; optional dashboard                         |
| M8        | Deploy, dogfood on real repos, blog post, demo video      |

Details and acceptance criteria: [docs/PLAN.md](docs/PLAN.md).

## License

MIT. See [LICENSE](LICENSE).

Status: in development, milestone M0 complete.
