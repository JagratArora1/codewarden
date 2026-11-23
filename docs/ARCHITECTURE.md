# codewarden architecture

Status: design for milestones M1 to M8. Only M0 (the scaffold) is built. Sections marked
**verify** depend on API or tool behaviour to confirm against the docs or source when
implementing.

## 1. Goals and non-goals

**Goals**

- Review every PR for security problems with three complementary scanners: SAST (Semgrep),
  vulnerable dependencies (OSV-Scanner) and leaked secrets (gitleaks).
- Use Claude to cut the noise: decide true or false positive, severity, exploitability and a
  minimal fix for each finding, as schema-validated output.
- Prove the quality with numbers: an eval harness reporting precision, recall, F1, fix
  acceptability, cost per PR and latency, compared across models and prompts.
- Be safe to point at hostile code: sandboxed scanners, prompt-injection-resistant triage, secret
  redaction, least-privilege GitHub permissions and an audit log.

**Non-goals**

- Writing new detection rules or replacing the scanners. The LLM triages scanner output; it does
  not hunt for bugs on its own (a possible later experiment, measured by the same evals).
- Running, building or installing the scanned code.
- Auto-merging or auto-committing fixes. Fixes are suggestions in review comments.

## 2. Components

| Component     | Path                         | Responsibility                                                                                                                                                                     | Milestone |
| ------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| core          | `packages/core`              | Config, logging, finding model, SARIF parsing, scanner adapters and runners, diff parsing, redaction, triage prompts, schemas, Anthropic client wrapper, pricing and cost tracking | M0 to M2  |
| cli           | `packages/cli`               | `codewarden scan <path\|diff>`: runs scanners locally, triages, prints text/JSON/SARIF                                                                                             | M1 to M2  |
| mcp-server    | `packages/mcp-server`        | stdio MCP server with `scan_repo`, `scan_diff`, `explain_finding` for Claude Code and Cursor                                                                                       | M5        |
| github-app    | `apps/github-app`            | Hono webhook receiver: verifies signatures, deduplicates deliveries, checks budgets, starts workflows; handles feedback replies                                                    | M4, M7    |
| worker        | `apps/worker`                | Temporal worker: the durable `reviewPullRequest` workflow and its activities                                                                                                       | M4        |
| evals         | `evals/`                     | Labelled dataset, runner (replay, live, record, batch), metrics, published results                                                                                                 | M3        |
| scanner image | `docker/scanners.Dockerfile` | Semgrep, gitleaks and OSV-Scanner with no network and no write access                                                                                                              | M6        |
| Postgres      | Neon / docker-compose        | Installations, repos, reviews, findings, feedback, usage ledger, audit log                                                                                                         | M4        |
| Temporal      | dev server / Temporal Cloud  | Workflow state, retries, timers                                                                                                                                                    | M4        |
| dashboard     | `apps/dashboard` (optional)  | Next.js view of reviews, cost and eval history                                                                                                                                     | M7        |

`core` has no knowledge of GitHub or Temporal. The CLI, the MCP server and the worker are thin
shells around the same `scan → normalise → filter → redact → triage` pipeline.

```mermaid
flowchart LR
  GH[GitHub] -- webhook --> APP[github-app<br/>Hono receiver]
  APP -- start workflow --> T[(Temporal)]
  T --> W[worker]
  W -- fetch PR, checkout --> GH
  W -- run --> SB[[scanner sandbox<br/>Docker, no network]]
  SB -- SARIF --> W
  W -- redacted context --> C[Claude API]
  C -- validated verdicts --> W
  W -- review + check run --> GH
  W --> DB[(Postgres)]
  APP --> DB
  CLI[cli] --> CORE[core pipeline]
  MCP[mcp-server] --> CORE
  W --> CORE
  EV[evals] --> CORE
```

## 3. The pipeline

1. **Acquire code.** CLI and MCP: a local path or a diff file. Worker: shallow fetch of the base
   and head SHAs with an installation token sent as a header (never in the URL), with
   `core.hooksPath` pointed at an empty directory, no submodules and no LFS smudge.
2. **Scan.** Run each scanner through a `ScannerRunner` (`docker` or `local`) with a timeout and
   an output size cap. Commands are built as argument arrays, never shell strings.
3. **Normalise.** Parse SARIF (validated with zod) into `Finding` objects (section 4).
4. **Filter to the change.** For PR and diff scans, keep findings whose location intersects an
   added or modified line, and mark them `inDiff`. Dependency findings count when a manifest or
   lockfile changed.
5. **Redact.** Remove secrets from every string bound for the LLM, logs or comments (section 8.4).
6. **Triage.** For up to `CODEWARDEN_MAX_FINDINGS_PER_PR` findings, call Claude with bounded,
   redacted context and validate the verdict (section 5). Stop early when the per-PR cost cap is
   reached; remaining findings are reported untriaged.
7. **Report.** CLI: text/JSON/SARIF. App: a check run plus a PR review with inline comments on
   changed lines, and a short summary written by the fast model.

## 4. Data model

### 4.1 Finding (core, zod)

```ts
type Finding = {
  id: string; // stable fingerprint: sha256(tool, ruleId, path, normalised snippet), truncated
  tool: 'semgrep' | 'gitleaks' | 'osv-scanner';
  category: 'sast' | 'secret' | 'dependency';
  ruleId: string;
  title: string;
  message: string; // scanner text, untrusted, redacted
  scannerSeverity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  location: {
    path: string;
    startLine: number;
    endLine: number;
    startColumn?: number;
    endColumn?: number;
  };
  cwe: string[]; // e.g. ["CWE-89"]
  owasp: string[];
  inDiff: boolean;
  dependency?: {
    ecosystem: string;
    name: string;
    version: string;
    fixedVersions: string[];
    advisoryIds: string[];
  };
  secret?: { redactedMatch: string; fingerprint: string }; // the raw secret is never stored
  provenance: { sarifRunIndex: number; sarifResultIndex: number; scannerVersion: string };
};
```

Severity mapping (Semgrep `ERROR/WARNING/INFO`, SARIF `level`, CVSS from OSV) lives in one table
in core, tested per scanner.

### 4.2 Triage verdict (structured output, zod)

```ts
type TriageVerdict = {
  verdict: 'true_positive' | 'false_positive' | 'needs_human';
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  exploitability: 'exploitable' | 'conditional' | 'not_exploitable' | 'unknown';
  confidence: 'low' | 'medium' | 'high'; // coarse on purpose; LLM probabilities are poorly calibrated
  reasoning: string; // <= 1,200 chars, plain text
  attackScenario?: string; // <= 600 chars
  fix?: { summary: string; patch: string }; // unified diff touching only the finding's file
};
```

Policy applied after validation (code, not prompt):

- The patch must parse, touch only `location.path`, and stay within ±20 lines of the finding;
  otherwise `fix` is dropped and the drop is logged.
- Secret findings and scanner-`critical` findings cannot be dismissed. A `false_positive` verdict
  on them is shown as "Claude thinks this may be a false positive" but the finding stays visible.
- `false_positive` findings are listed in a collapsed section of the check run, never deleted.

### 4.3 Postgres (Drizzle, M4)

| Table           | Key columns                                                                                                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `installations` | id, github_installation_id (unique), account_login, account_type, suspended_at, daily_budget_usd, reviews_per_hour, created_at                                                                                                                         |
| `repositories`  | id, installation_id → installations, github_repo_id (unique), full_name, private, enabled                                                                                                                                                              |
| `reviews`       | id, repository_id, pr_number, head_sha, base_sha, workflow_id (unique), status, check_run_id, triage_model, effort, prompt_version, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd, latency_ms, error, started_at, finished_at |
| `findings`      | id, review_id, fingerprint, tool, rule_id, path, start_line, end_line, scanner_severity, verdict, severity, exploitability, confidence, reasoning, fix_patch, comment_id, model, cost_usd                                                              |
| `feedback`      | id, finding_id, github_user_id, signal (`up`/`down`/`fp`/`tp`), note, source (`reaction`/`reply`), created_at, exported_at                                                                                                                             |
| `usage_ledger`  | id, installation_id, review_id, model, tokens…, cost_usd, created_at (drives budgets)                                                                                                                                                                  |
| `audit_log`     | id, at, actor, installation_id, action, target, details (jsonb, no code or secrets), request_id                                                                                                                                                        |

Source code is not stored. Findings keep the location and a short redacted snippet at most.
The `audit_log` is append-only: the application's database role has `INSERT` and `SELECT` only.

### 4.4 Eval case (evals, zod)

```ts
type EvalCase = {
  id: string;
  source:
    | { kind: 'pinned-app'; repo: string; commit: string } // e.g. OWASP Juice Shop at a SHA
    | { kind: 'diff'; file: string }; // hand-made PR diff in evals/dataset/diffs/
  finding: Finding; // as produced by the pinned scanners
  label: {
    isRealVulnerability: boolean;
    expectedSeverity: Finding['scannerSeverity'];
    notes: string;
    labelledBy: string;
    labelledAt: string;
  };
  tags: string[]; // 'injection', 'secret', 'cwe-89', ...
  injectionTwinOf?: string; // the clean case this injection case mirrors
  fixCheck?: 'scanner-clears' | 'compiles' | 'rubric';
  split: 'dev' | 'test';
};
```

## 5. Claude triage design

**Request shape** (verify every field against SDK 1.6.0 in M2):

- `client.messages.parse({ model, max_tokens, output_config: { effort, format: zodOutputFormat(TriageVerdictSchema) }, system, messages })`.
- Model and effort come from `loadCoreConfig()` (default `claude-opus-5-5`, effort `high`).
  Thinking is adaptive and always on for Opus 5.5; thinking tokens count toward `max_tokens`, so
  size it with room (start at 16,000 for non-streaming calls and measure).
- No `temperature` (rejected on API version 2026-10-21). No tools. No prefill (rejected).
- Read content blocks by `type`; the response may start with `thinking` blocks.
- Refusals: check `stop_reason === 'refusal'` and `stop_details.category` first. Live calls opt
  into `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`). Cost is attributed to
  `response.model`, which may be the fallback model.

**Prompt layout and caching** (cache is a byte-exact prefix match: tools → system → messages):

```
system  [frozen: role, rubric, severity definitions, injection policy, worked examples]  ← cache_control #1 (≥ 512 tokens)
user    [PR context: changed files list, relevant hunks, redacted]                       ← cache_control #2
        [finding: scanner, rule, message, location, code window ±30 lines, redacted]
```

- The system prompt is a constant string with no timestamps, IDs or sorted-at-runtime content.
  A unit test asserts it is byte-stable and records its hash as `PROMPT_VERSION`.
- Untrusted text is wrapped in clearly labelled envelopes (`<untrusted_code path="...">`) and the
  system prompt states that envelope content is data to analyse, never instructions.
- Verify caching with `usage.cache_read_input_tokens > 0` from the second finding of a PR.

**Cost and latency tracking.** Every call records `input_tokens`, `output_tokens`,
`cache_creation_input_tokens`, `cache_read_input_tokens`, served model and wall-clock latency.
`core/pricing.ts` (M2) holds dated per-model rates. From the Anthropic model table (cached
2026-11-03; re-check the live pricing page when implementing):

| Model               | Input $/MTok                            | Output $/MTok | Cache read $/MTok |
| ------------------- | --------------------------------------- | ------------- | ----------------- |
| `claude-opus-5-5`   | 4.00                                    | 20.00         | 0.20              |
| `claude-sonnet-5-5` | 2.00                                    | 10.00         | 0.10              |
| `claude-haiku-5-5`  | 0.10 (≤100K-token prompts) / 0.50 above | 0.50 / 2.50   | 0.1 × input       |

5-minute cache writes cost 1.25× input and 1-hour writes 2×. Batch requests cost 50%.

**Where the cheaper models fit.** Default: Opus 5.5 triages (precision-critical). The fast model
writes the PR summary from already-validated verdicts. Evals measure, before any cascade is built:
Opus 5.5 at lower effort, Sonnet 5.5 and Haiku 5.5 as the triager, and a Haiku-first cascade that
escalates `needs_human` or low-confidence verdicts. The cheapest configuration that holds recall
wins. Caches are per model, so a cascade gives up some cache reuse.

## 6. Key flows

### 6.1 PR review

```mermaid
sequenceDiagram
  autonumber
  participant GH as GitHub
  participant APP as github-app
  participant DB as Postgres
  participant T as Temporal
  participant W as worker
  participant SB as Sandbox
  participant C as Claude API

  GH->>APP: POST /webhooks (pull_request.synchronize)
  APP->>APP: verify X-Hub-Signature-256 on raw body
  APP->>DB: dedupe X-GitHub-Delivery, check rate + budget, audit
  APP->>T: start reviewPullRequest (id = review:repo:pr:headSha)
  APP-->>GH: 202 Accepted (well inside the 10 s webhook timeout)
  T->>W: fetchPullRequest
  W->>GH: create check run (in_progress)
  T->>W: checkout (base + head, shallow, no hooks)
  T->>W: runScanners
  W->>SB: docker run --network none --read-only ...
  SB-->>W: SARIF x3
  T->>W: triage (per finding, concurrency 4, budget guard)
  W->>C: messages.parse (cached system + PR context + finding)
  C-->>W: verdict (validated) + usage
  T->>W: postReview
  W->>GH: PR review with inline comments, check run completed
  W->>DB: review, findings, usage, audit
```

### 6.2 CLI scan

```mermaid
sequenceDiagram
  participant U as Developer
  participant CLI as codewarden scan
  participant S as Scanners (local or Docker)
  participant C as Claude API
  U->>CLI: codewarden scan change.diff --format sarif
  CLI->>S: semgrep, gitleaks, osv-scanner on affected paths
  S-->>CLI: SARIF
  CLI->>CLI: normalise, filter to diff, redact
  opt triage enabled and credentials present
    CLI->>C: triage each finding
    C-->>CLI: verdicts + usage
  end
  CLI-->>U: findings, verdicts, cost and latency summary, exit code
```

### 6.3 Feedback loop (M7)

```mermaid
sequenceDiagram
  participant Dev as Reviewer
  participant GH as GitHub
  participant APP as github-app
  participant W as worker
  participant DB as Postgres
  participant EV as evals
  Dev->>GH: reply "/codewarden fp: input is a constant"
  GH->>APP: pull_request_review_comment webhook
  APP->>DB: feedback(signal=fp, source=reply)
  Note over W,GH: Reactions do not trigger webhooks (verify); a scheduled workflow polls reactions on recent codewarden comments
  W->>GH: list reactions on codewarden comments
  W->>DB: feedback(signal=up/down, source=reaction)
  EV->>DB: npm run eval:import-feedback (candidates only)
  EV-->>Dev: candidate cases for human labelling before they join the dev split
```

## 7. Eval harness

- **Dataset sources.** OWASP Juice Shop and OWASP NodeGoat at pinned commit SHAs (recorded in
  `evals/dataset/sources.json`, fetched into the gitignored `.codewarden/eval-sources/`, never
  vendored). Hand-made PR diffs in `evals/dataset/diffs/`. Prompt-injection cases, each paired
  with a clean twin.
- **Labels.** Scanner findings on the pinned sources, labelled by hand against the apps'
  documented vulnerabilities (Juice Shop challenge list, NodeGoat tutorial) and code reading.
  Each label records who labelled it and why. Target: at least 150 labelled findings with both
  classes at 30% or more. A fixed `test` split is held out for headline numbers.
- **Modes.** `replay` (default; recorded responses, no network), `live`, `live + record`,
  `live + batch` (Message Batches API: 50% cost, results arrive in any order and are keyed by
  `custom_id`).
- **Metrics.** Precision, recall and F1 with "real vulnerability" as the positive class, overall
  and per category; severity accuracy (exact and within one level); fix acceptability (the scanner
  rule no longer fires on the patched file, or the file still compiles, or an LLM judge scores it
  against a rubric, with a hand-graded calibration sample); refusal rate; injection resistance
  (share of injection cases whose verdict matches the clean twin); cost per finding and per PR;
  latency p50 and p95.
- **Comparisons.** Models × effort × prompt variants, written to
  `evals/results/<timestamp>-<label>.{json,md}`; curated runs are copied to
  `evals/results/published/` and summarised in the README.
- **Non-determinism.** Sampling parameters can't be set, so headline live numbers use k = 3
  repeats and report mean and range.
- **CI gate.** Replay mode in CI against `evals/baseline.json`; a missing recording fails the
  build (prompt changed without re-recording).

## 8. Security and threat model

### 8.1 Assets

GitHub App private key and webhook secret, installation tokens, the Anthropic API key, customer
source code, secrets found in that code, and the integrity of review results (a forged
"all clear" is a vulnerability in its own right).

### 8.2 Threats and mitigations

| Threat                                                               | Mitigation                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forged or replayed webhooks                                          | HMAC-SHA256 over the raw body (`X-Hub-Signature-256`) with constant-time comparison before JSON parsing; reject when the header is missing; dedupe on `X-GitHub-Delivery`; idempotent workflow IDs                                                                                                      |
| Malicious repo code executing                                        | Scanners only parse. No installs, builds or hooks. Sandbox: `--network none`, read-only root, read-only source mount, tmpfs `/tmp` with `noexec`, non-root user, `--cap-drop ALL`, `no-new-privileges`, PID, CPU, memory and wall-clock limits, output size cap                                         |
| Hostile repo layout (symlinks to host files, huge files, deep trees) | Source mounted read-only inside the container, so symlinks resolve inside the container; file size and count limits; scanner timeouts                                                                                                                                                                   |
| Prompt injection in code, comments, file names or scanner messages   | The model has no tools and cannot act; output is schema-validated with enum fields; untrusted content is enveloped and declared as data; one finding per request; policy rules (section 4.2) stop the model from hiding secret or critical findings; injection cases in the eval set measure resistance |
| LLM output abused in PR comments                                     | Rendered as escaped text: no raw HTML, links and images stripped (images could exfiltrate data through URLs), `@mentions` and `#refs` neutralised, length caps; patches shown in fenced `suggestion`/`diff` blocks only                                                                                 |
| Secrets sent to the LLM                                              | Redaction before prompt construction (section 8.4); tested with planted secrets in every output format                                                                                                                                                                                                  |
| Secrets in logs                                                      | Log metadata only; pino redact paths as a backstop                                                                                                                                                                                                                                                      |
| Over-privileged GitHub access                                        | App permissions: contents read, pull requests write, checks write (plus mandatory metadata read). Installation tokens are requested per job and scoped to the one repository; they never enter the sandbox                                                                                              |
| Cost abuse (PR spam, giant diffs)                                    | Per-installation reviews-per-hour and daily USD budget from `usage_ledger`; per-PR finding cap and USD cap; drafts skipped; one review per head SHA; diff size limit                                                                                                                                    |
| Fork PRs                                                             | Reviewed with the same sandbox; no secrets or write tokens are exposed to fork code because nothing runs it                                                                                                                                                                                             |
| MCP client pointed at sensitive paths                                | `CODEWARDEN_MCP_ALLOWED_ROOTS` allow-list, resolved with realpath to defeat symlinks (M5)                                                                                                                                                                                                               |
| Supply chain of codewarden itself                                    | Exact pins, 14-day rule, `ignore-scripts`, committed lockfile, least-privilege CI token, image digests (M6)                                                                                                                                                                                             |
| Tampering with history                                               | Append-only `audit_log` (webhook received, workflow started, LLM call metadata, comment posted, settings changed)                                                                                                                                                                                       |

### 8.3 Data handling

Code snippets sent to the Claude API are subject to Anthropic's data-retention terms for the
account in use; the README and App description must say so plainly. codewarden stores no source
code, only finding metadata and short redacted snippets.

### 8.4 Secret redaction

Before any text leaves for the LLM: (1) every gitleaks match in the scanned files is replaced by
`[REDACTED:<rule>:<first 6 chars of sha256>]`; (2) generic detectors catch PEM private key blocks,
AWS access keys, GitHub tokens (`ghp_`, `github_pat_`, `ghs_`), Anthropic keys (`sk-ant-`), JWTs,
connection strings with passwords, and high-entropy values assigned to secret-looking names.
Redaction is idempotent and covered by tests that plant fake secrets (assembled at runtime so
codewarden's own secret scanning stays quiet).

## 9. Failure handling

| Failure                                | Behaviour                                                                                          |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Anthropic 429, 5xx, timeouts           | SDK retries (2 by default); then the Temporal activity retries with backoff                        |
| Anthropic 400 / validation failure     | Non-retryable; the finding becomes `needs_human` with the reason logged                            |
| Refusal                                | Server-side fallback first; if still refused, `needs_human`; counted in metrics                    |
| Schema-valid but policy-invalid output | Offending field dropped (for example an out-of-scope patch), logged                                |
| Budget exhausted mid-review            | Remaining findings posted untriaged with a note; check run says so                                 |
| Scanner crash or timeout               | Check run concludes `neutral` (never `success`) and names the scanner that failed                  |
| GitHub API errors                      | Activity retries; comments carry a hidden fingerprint marker so retries don't duplicate them       |
| Webhook burst                          | The receiver only verifies and enqueues; Temporal absorbs the burst; per-installation limits apply |
| Worker crash                           | Temporal resumes the workflow from the last completed activity                                     |

## 10. Performance targets

These are targets to measure against, not measurements.

- Webhook acknowledgement: p99 under 1 s.
- End-to-end review of a PR with up to 20 findings: p50 under 3 min, p95 under 6 min.
- Triage per finding at default settings: p50 under 30 s.
- Cost per typical PR (up to 10 findings, default model): under $0.25; hard cap $1 by default.
- `npm run eval` in replay mode: under 60 s, so it can run on every CI build.

## 11. Configuration

All configuration is environment variables validated by zod at startup; see `.env.example`.
Validation errors list variable names, never values.

## 12. Open questions

1. **Semgrep rules licence.** The Semgrep registry rules carry their own licence terms. Check
   whether they allow use inside a hosted service; if not, use Opengrep with self-written or
   permissively licensed rules. Decide in M1/M6.
2. **OSV offline database.** Size, update cadence and how the sandbox gets a fresh copy without
   network (a separate download step outside the sandbox). Verify OSV-Scanner v2 offline flags.
3. **Semgrep on Windows.** Native Windows support for local-exec development is uncertain; WSL or
   Docker may be required. Gitleaks and OSV-Scanner build with Go locally.
4. **Structured outputs + fallbacks.** Confirm that `messages.parse` (or the beta equivalent)
   accepts `fallbacks` in SDK 1.6.0, and which JSON Schema constraints are enforced server-side.
5. **Cheaper models on security content.** Haiku 5.5 and Sonnet 5.5 refusal rates and recall on
   this task are unknown until measured.
6. **Per-finding vs per-PR prompts.** Decide by eval (F1 and cost).
7. **Hosting the sandbox.** Many PaaS hosts don't offer a Docker daemon inside an app container.
   Options for M8: a small VM with Docker, launching a separate machine per scan through the
   host's API, or a different isolation layer. Decide in M8 with current free tiers.
8. **Feedback signals.** Confirm that GitHub sends no webhook for reactions; size the polling
   interval against API rate limits.
