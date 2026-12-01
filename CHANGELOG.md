# Changelog

All notable changes to codewarden. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Design decisions are numbered `Dnn` in
[docs/DECISIONS.md](docs/DECISIONS.md); tasks are numbered as in [docs/PLAN.md](docs/PLAN.md).

## Unreleased

### Changed

- eslint 10.15.0 and typescript-eslint 8.73.0, which bring a fixed `minimatch` themselves; the
  `minimatch` override for GHSA-g3hv-75wg-m249 is removed (D15).

## 0.1.0 - 2026-11-30

The first version: scanner findings normalised into one model, Claude triage built and tested
offline, a GitHub App that reviews pull requests through a durable workflow, a hardened scanner
sandbox, an eval harness with measured results on 182 human labels, and a hosted mode that
reviews pull requests without a PC. Live triage and the eval numbers use OpenAI (D77, D78);
Claude triage is built and tested offline (see "Not in this release").

### Added

**Scanners, findings and the CLI (M1)**

- One zod-validated finding model for Semgrep (code), gitleaks (secrets) and OSV-Scanner
  (dependencies), with stable, line-independent finding IDs and one severity table (D22, D23).
- A SARIF 2.1.0 reader that skips and counts malformed results instead of failing the run (D24).
- Adapters for Semgrep 1.184.0, gitleaks 8.30.1 and OSV-Scanner 2.7.0 (JSON, which carries fixed
  versions), tested on real output captured from a deliberately vulnerable fixture app.
  Suppressions and scanner configuration in the scanned code are ignored by default (D25 to D28).
- A scanner runner interface and a development-only local runner: no shell, a timeout, an output
  cap and an allow-listed environment (D29).
- A unified-diff parser and filtering of findings to the lines a change adds (D16, D30).
- Secret redaction: gitleaks matches plus linear-time generic detectors, applied when findings are
  built, so no finding holds a detectable secret (D31).
- `codewarden scan <path|diff>` with text, JSON and SARIF output and `--fail-on`. Exit codes: 0
  clean, 1 findings at or above the threshold, 2 an error or an incomplete scan, which is never
  reported as clean (D32).

**Claude triage (M2), tested with a mocked client**

- A triage verdict schema and a deterministic policy: the model can't dismiss secrets or
  scanner-critical findings, and out-of-scope patches are dropped (D33).
- A frozen, byte-stable system prompt, with untrusted content in envelopes and redacted code
  windows (D34).
- A client over the official SDK: structured output validated with our own zod schema, an
  explicit effort, prompt caching, the server-side refusal fallback and typed errors. Refusals and
  invalid answers are results that keep their usage and latency (D8, D36).
- Per-model pricing copied from the live price page on 2026-11-24, and a per-PR budget guard
  (D39).
- An orchestrator: severity order, a concurrency limit, a finding cap, a budget stop, and
  `needs_human` on a refusal or an invalid answer. It logs metadata only (D41).
- A sanitiser for model text shown in Markdown (D45), and triage in the CLI when credentials are
  present, with a cost and latency summary (D46).

**GitHub App and durable reviews (M4)**

- The webhook receiver (Hono): signature verification over the raw body, delivery dedupe, audited
  forged deliveries, a per-installation hourly rate limit and a 202 acknowledgement (D47, D55).
  Its `/healthz` is live on Vercel (D21).
- A registration guide and one-click registration through GitHub's manifest flow with
  `npm run setup:app` (D48), and a smee.io relay for the trial on Jagrat's PC (D37, D42).
- `packages/db`: the Postgres schema, hand-written migrations with a checksummed migrator, and an
  append-only audit log (D49).
- The Temporal `reviewPullRequest` workflow, with timeouts, retries and heartbeats per activity
  (D50, D56).
- An isolated checkout (D51), the scan and triage activities (D52), and the check run plus one
  review per commit, with inline comments on changed lines and idempotency markers counted only
  from the App's bot (D53).
- A daily spend budget per installation from a usage ledger, and audit rows for every externally
  visible action (D55).
- Demonstrated on a private test repository: a check run and inline comments, a redelivered
  webhook ignored, a forged webhook rejected and audited, and a review that finished after its
  worker was killed mid-scan (D54, D56).

**Scanner sandbox (M6)**

- The scanner image: pinned base-image digests, Semgrep 1.184.0, gitleaks 8.30.1 and OSV-Scanner
  2.7.0, run as `nobody`, with the OSV offline database mounted read-only. Built with
  `npm run sandbox:build`; the database comes from `npm run osv-db:refresh` (D43, D57).
- The Docker runner: no network, a read-only root and source, a `noexec` `/tmp`, no capabilities,
  `no-new-privileges`, and memory, CPU, PID, time and output limits (D43).
- Isolation and hostile-repository test suites, run against the built image in CI (`sandbox`
  job), and the Postgres and Temporal integration tests in CI (`services` job) (D57, D60).
- A threat-model review (ARCHITECTURE §8); codewarden's scan of its own repository finds only its
  deliberate fixtures (D58).

**Eval harness (M3), built and tested offline**

- The eval case schema, the dataset loader and `npm run eval:validate` (D40).
- OWASP Juice Shop v20.4.0 and OWASP NodeGoat pinned to commits and fetched without installing
  or running them (`npm run eval:fetch`), and their scanner captures: 289 unlabelled candidate
  findings (`npm run eval:capture`, D59).
- 19 hand-made diffs, 8 of them prompt-injection twins of clean diffs, with 27 candidate findings
  (D60).
- The runner: replay from recordings keyed by a hash of the request (the default, offline),
  `--live` and `--live --record` (D61).
- Report metrics, written as JSON and Markdown: precision, recall and F1 overall and per
  category, severity accuracy, refusal rate, injection resistance, cost per finding and per
  review, and latency p50 and p95 (D62).
- Deterministic fix checks on untrusted patches: applied to a copy with `git apply`, then a
  compile check and the scanner re-run (D63).
- A CI gate that replays a synthetic harness dataset against `evals/baseline.json`; it tests the
  harness, not a model, and a changed prompt fails until it is re-recorded (D64).

**MCP server (M5)**

- A stdio MCP server (`npm run mcp`) with `scan_repo`, `scan_diff` and `explain_finding` for
  Claude Code and Cursor: allowed roots checked lexically and by realpath on every call, a
  per-session findings cache, scans run one at a time, a session triage budget, and results
  redacted again and marked untrusted. Setup in [docs/MCP.md](docs/MCP.md) (D66).
- The Docker sandbox for MCP scans (`CODEWARDEN_SANDBOX=docker`), a `list_findings` tool that
  pages past the first 100 findings, cancellation that stops the scanners, and progress
  notifications (D69).

**Reviewer feedback (M7)**

- `/codewarden fp|tp <reason>` replies on codewarden's review comments, accepted only from people
  with write access and stored in Postgres; 👍 and 👎 on its comments, polled hourly (GitHub
  sends no reaction webhook); `npm run eval:import-feedback` turns replies into candidate cases a
  person must confirm, which join the dev split only; feedback metrics per rule and per model in
  the eval report (D70).

**Detection and labelling**

- codewarden's Semgrep pack grows from 4 to 27 JS/TS rules (NoSQL, code and regex injection, path
  traversal, SSRF, open redirect, XSS, weak crypto, JWT misuse, insecure cookies, CORS, prototype
  pollution, XXE, disabled TLS checks), each tested with `semgrep --test`; the eval captures were
  re-made with them: 348 candidates (D71).
- OpenAI as a second triage provider (`CODEWARDEN_TRIAGE_PROVIDER=openai`), under a hard
  US$1 lifetime spend cap shared by the CLI, the worker, the MCP server and live evals, with a
  notice in the review once 80% is spent (D77). Claude stays the default.
- `npm run eval:label`: a terminal helper for people to label eval candidates, one key per
  answer with the code on screen, resumable, refusing Claude as a labeller (D72).

**Trial operations (M8)**

- `npm run trial:start` starts the docker-compose Postgres and Temporal, applies the migrations,
  checks what the receiver, relay and worker need, and prints the three commands to run.
  `npm run trial:health` checks the running stack, one line per part. See step 8 of
  [docs/GITHUB_APP.md](docs/GITHUB_APP.md).
- `npm run app:rotate-webhook` renews the App's webhook secret and smee.io channel in one step
  and writes both to `.env`, printing neither (D65).
- Abandoned checkout workspaces are swept when the worker starts (D68).
- At most two activities at a time, a compose Temporal that keeps its state and restarts with
  Docker (D74), the receiver retrying a namespace that isn't ready yet (D75), and
  `npm run trial:run` to start the trial's processes hidden (D76).
- This security policy ([SECURITY.md](SECURITY.md)) and this changelog.
- The trial from 2026-11-27 to 2026-11-30 on two of Jagrat's repositories: Claude Code opened
  the PRs (genuine fixes on both, planted-issue drafts only on the one that was private, closed after
  review), because no other development was planned there (D73). 24 PRs and 25 reviews: the 20
  genuine changes had no findings, and each of the 4 planted issues was found where planted (37
  findings in all, no false positive). The trial reviews were scan-only, so they cost no triage (D86).

**Hosted mode and limits on who spends the API key (M8)**

- Reviews without a PC: the Vercel receiver (https://codewarden.jagratarora.com) dispatches one
  GitHub Actions run per review (`review.yml`, `npm run review:once`) that uses the scanner
  image from GHCR, with Neon Postgres for dedupe, audit, usage and the shared spend ledger (D80).
  Reviewer feedback replies run `feedback.yml`, reactions are polled every 6 hours, and only
  replies from owners, members and collaborators are forwarded (D83).
- Pull requests from forks are scanned only, never triaged, so anyone who can open a PR on a
  public repository can't spend the installation owner's API budget (D85).
- Each install path tells people to bring their own Anthropic or OpenAI key: codewarden ships
  with none, and the maintainer's hosted App reviews only the maintainer's repositories (D85).
- Activities heartbeat every 3 minutes and scans get three attempts under load (D79). The
  lifetime cap is US$2 on the maintainer's deployment (D82).

### Security

The security properties codewarden claims, and how to report a vulnerability privately, are in
[SECURITY.md](SECURITY.md), with the threat model in
[ARCHITECTURE §8](docs/ARCHITECTURE.md#8-security-and-threat-model).

### Not in this release

- **Eval numbers on 59 test cases only.** 182 human labels; OpenAI only (`gpt-6-luna` k = 3 at
  high, plus medium and low effort; `gpt-6.1-terra` once), D78 and D84. No Claude numbers yet (no
  Anthropic key) and no prompt variant.
- **Live triage through OpenAI only**, capped at US$2 for the project (D77, D82); Claude triage is
  built and tested with a mocked client and runs once `ANTHROPIC_API_KEY` is set.
- The dashboard (M7, optional) is not built.
