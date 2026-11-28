# codewarden architecture

Status: design for milestones M1 to M8. Built so far: M0 (the scaffold), the finding model
(§4.1, task 1.1), and the webhook receiver's health check, signature check and Vercel
deployment (§13). Sections marked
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
  provenance: { runIndex: number; resultIndex: number; scannerVersion: string };
};
```

Severity mapping (Semgrep `ERROR/WARNING/INFO`, SARIF `level`, CVSS from OSV) lives in one table
in core, tested per scanner.

As built in task 1.1 (`core/src/finding.ts`, `core/src/severity.ts`; DECISIONS D22, D23):

- The zod schema is a union on `category` rather than optional fields: a `secret` finding always
  has `secret`, a `dependency` finding always has `dependency`, and nothing else has either.
- `id` hashes `[scheme version, tool, ruleId, path, content, occurrence]`. Content is the
  whitespace-collapsed matched code (SAST), the secret's digest prefix (never the raw secret), or
  the package's ecosystem, name and version. Line numbers aren't hashed, so an ID survives code
  moving above it; identical content in one file is numbered by position.
- Adapters create findings only through `buildFindings(drafts)`, which cleans scanner text
  (control characters, terminal escapes, bidi controls), caps lengths, normalises CWE and OWASP
  tags, and returns invalid drafts separately with reasons but no values, so one bad result never
  stops a run.
- Paths are scan-root-relative and `/`-separated; anything absolute or containing `.`/`..`
  segments is rejected. Other odd characters are allowed and must be escaped by renderers. Code
  that reads files by `location.path` still resolves it against the root and checks it stays
  inside (symlinks included).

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

As built in task 2.1 (D33): the schema sent to the API has no length limits (structured outputs
don't enforce them; the SDK would fail the parse client-side), so the policy truncates text
instead; `fix` and `attackScenario` are nullable on the wire; and the severity of an
undismissable finding can't be lowered below the scanner's.

### 4.3 Postgres (Drizzle, M4)

| Table                | Key columns                                                                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `installations`      | id, github_installation_id (unique), account_login, account_type, suspended_at, daily_budget_usd, reviews_per_hour, created_at                                                                                                                                                  |
| `repositories`       | id, installation_id → installations, github_repo_id (unique), full_name, private, enabled                                                                                                                                                                                       |
| `reviews`            | id, repository_id, pr_number, head_sha, base_sha, workflow_id (unique), status, check_run_id, triage_model, effort, prompt_version, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd, latency_ms, error, started_at, finished_at                          |
| `findings`           | id, review_id, fingerprint, tool, rule_id, path, start_line, end_line, scanner_severity, verdict, severity, exploitability, confidence, reasoning, fix_patch, comment_id, model, cost_usd                                                                                       |
| `feedback`           | id, finding_id, github_user_id, signal (`up`/`down`/`fp`/`tp`), note, source (`reaction`/`reply`), created_at, exported_at                                                                                                                                                      |
| `finding_feedback`   | finding_id (from the marker), repo id and name, PR, commit, github_user_id, signal (`up`/`down`/`fp`/`tp`), reason (redacted), source (`reaction`/`reply`), source id, tool, rule, model, created_at, exported_at. Used since M7 (D70); the `feedback` table above stays unused |
| `usage_ledger`       | id, installation_id, review_id, model, tokens…, cost_usd, created_at (drives budgets)                                                                                                                                                                                           |
| `webhook_deliveries` | delivery_id (`X-GitHub-Delivery`, primary key), received_at (dedupe, D47)                                                                                                                                                                                                       |
| `audit_log`          | id, at, actor, installation_id, action, target, details (jsonb, no code or secrets), request_id                                                                                                                                                                                 |

Source code is not stored. Findings keep the location and a short redacted snippet at most.
The `audit_log` is append-only: the application's database role (`codewarden_app`) has `INSERT`
and `SELECT` only, and triggers reject `UPDATE`, `DELETE` and `TRUNCATE` for every role. The
schema lives in `packages/db`: hand-written SQL migrations plus Drizzle tables for queries (D49).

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

As built in task 3.1 (D40): on disk, `evals/dataset/` holds `sources.json`, `captures/<id>.json`
(scanner findings per scan root) and `cases/*.json` (labels keyed by capture and finding ID),
joined by `loadDataset`. Labels may also carry `review` (only `claude-draft` labels do);
unreviewed drafts never feed published numbers. Unlabelled findings are allowed and ignored.

## 5. Claude triage design

**Request shape** (verify every field against SDK 1.6.0 in M2):

- `client.beta.messages.create({ model, max_tokens, output_config: { effort, format: betaZodOutputFormat(TriageVerdictWireSchema) }, betas, fallbacks, system, messages })`, then our own validation (D36: `parse` would throw away usage and the refusal category on a mismatch).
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
- As built (D34): envelope content can't contain `<untrusted_` or `</untrusted_` (broken to
  `&lt;`), invisible and bidi characters are shown as `\u{..}` escapes, and code windows are
  read only from files whose realpath stays inside the scan root, then redacted whole before the
  30-line context window is cut.

**Cost and latency tracking.** Every call records `input_tokens`, `output_tokens`,
`cache_creation_input_tokens`, `cache_read_input_tokens`, served model and wall-clock latency.
`core/pricing.ts` holds dated per-model rates, checked against
https://platform.claude.com/docs/en/about-claude/pricing on 2026-11-24 (D39), in USD per million
tokens:

| Model                                          | Input | 5-minute cache write | Cache read | Output |
| ---------------------------------------------- | ----- | -------------------- | ---------- | ------ |
| `claude-opus-5-5`                              | 4.00  | 5.00                 | 0.20       | 20.00  |
| `claude-sonnet-5-5`                            | 2.00  | 2.50                 | 0.10       | 10.00  |
| `claude-haiku-5-5`                             | 0.10  | 0.125                | 0.01       | 0.50   |
| `claude-haiku-5-5`, prompt over 100,000 tokens | 0.50  | 0.625                | 0.05       | 2.50   |

Cache-read multipliers differ by model (0.05x input on Opus 5.5 and Sonnet 5.5, 0.025x on Fable
5.x, 0.1x on most others). 1-hour cache writes cost 2x input. The Batch API halves input and
output. A fallback is billed at the fallback model's rates.

**The provider seam and OpenAI (D77).** The orchestrator calls a `TriageClient`
(`core/triage/provider.ts`): `triage(prompt, options)` returns the same `TriageCallResult` for
every vendor, and `maxCallCostUsd` bounds a call's cost before it is sent. `anthropicTriageClient`
wraps `callTriage` unchanged. `openAITriageClient` (`core/triage/openai-client.ts`, `openai`
7.56.0) sends the same system prompt as `instructions` and the same enveloped, redacted user
content to `client.responses.create` with `text.format = zodTextFormat(TriageVerdictWireSchema)`,
`reasoning.effort` (codewarden's levels map 1:1), `store: false`, no tools and `maxRetries: 0`;
it reads a `refusal` content part (or `incomplete_details.reason === 'content_filter'`) as a
refusal before any content, then validates with zod. Usage splits `input_tokens` into uncached,
cached and cache-written tokens and is priced by the model the response names (a dated snapshot
is priced as its base model). `createTriageClient` (`core/triage/factory.ts`) picks the provider
from `CODEWARDEN_TRIAGE_PROVIDER` and wraps it in `withLifetimeBudget` whenever a lifetime cap
applies (always for OpenAI, default US$1): each call reserves its worst-case cost (prompt bytes
plus framing at the dearest prompt rate, plus `max_output_tokens` at the output rate) in an
append-only, lock-protected JSON Lines ledger (`~/.codewarden/spend-ledger.jsonl`) shared by the
CLI, the worker, the MCP server and live evals, then settles at the priced usage. OpenAI rates
(USD per million tokens, Standard tier, checked 2026-11-27 on
https://developers.openai.com/api/docs/pricing; cache writes from the prompt-caching guide):

| Model           | Input | Default (30-minute) cache write | Cache read | Output |
| --------------- | ----- | ------------------------------- | ---------- | ------ |
| `gpt-6-luna`    | 0.10  | 0.125                           | 0.01       | 0.50   |
| `gpt-6.1-terra` | 1.00  | 1.25                            | 0.05       | 5.00   |
| `gpt-6.2-sol`   | 2.00  | 2.50                            | 0.10       | 10.00  |

Prompts over 272K input tokens pay 2x input and cache rates and 1.5x output for the whole request.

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
  APP->>W: start recordFeedback (verified, deduped, 202)
  W->>GH: parent is the bot's finding comment? replier has write access?
  W->>DB: finding_feedback(signal=fp, source=reply)
  Note over W,GH: GitHub sends no reaction webhook (checked, D70); an hourly cron workflow polls reactions on recent codewarden comments
  W->>GH: list reactions on codewarden comments
  W->>DB: finding_feedback(signal=up/down, source=reaction)
  EV->>DB: npm run eval:import-feedback (candidates only)
  EV-->>Dev: candidate cases for human labelling before they join the dev split
```

In hosted mode (§13.4, D83) the same activities run without Temporal: the receiver dispatches
`feedback.yml` (`npm run feedback:once`) for each reply instead of starting `recordFeedback`,
and `reactions.yml` (`npm run reactions:once`) polls hourly on a GitHub Actions schedule instead
of the cron workflow, which a worker with `CODEWARDEN_REVIEW_BACKEND=actions` doesn't start. The
checks, the idempotent rows (keyed on the reply or reaction ID), the reaction and the audit rows
are unchanged; the database is Neon.

## 7. Eval harness

- **Dataset sources.** OWASP Juice Shop and OWASP NodeGoat at pinned commit SHAs (recorded in
  `evals/dataset/sources.json`, fetched into the gitignored `.codewarden/eval-sources/`, never
  vendored). Hand-made PR diffs in `evals/dataset/diffs/`. Prompt-injection cases, each paired
  with a clean twin.
- **Labels.** Scanner findings on the pinned sources, labelled by hand against the apps'
  documented vulnerabilities (Juice Shop challenge list, NodeGoat tutorial) and code reading.
  Each label records who labelled it and why. Target: at least 150 labelled findings with both
  classes at 30% or more. A fixed `test` split is held out for headline numbers.
- **Capture method (task 3.3a, D59).** `npm run eval:fetch` shallow-fetches each pinned commit
  with host git config and hooks shut out, and removes Juice Shop's `vuln-code-snippet` label
  comments (line numbers kept) so the model never reads a label in the code it judges.
  `npm run eval:capture` runs codewarden's own pipeline over each checkout (every scanner,
  in-repo suppressions ignored, no diff filter) and writes `evals/dataset/captures/<id>.json`:
  the redacted findings, the scanner versions and a sha256 digest of the rules. An incomplete
  scan is never captured. Labels are written against these findings, so a change of rules
  shows up as a digest change. Labelling is Jagrat's (D38).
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
  build (prompt changed without re-recording). Until the first live run it replays a synthetic
  harness dataset (`evals/fixtures/harness`, D64) that tests the harness, not a model.

## 8. Security and threat model

### 8.1 Assets

GitHub App private key and webhook secret, installation tokens, the Anthropic API key, customer
source code, secrets found in that code, and the integrity of review results (a forged
"all clear" is a vulnerability in its own right).

### 8.2 Threats and mitigations

| Threat                                                                | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Forged or replayed webhooks                                           | HMAC-SHA256 over the raw body (`X-Hub-Signature-256`) with constant-time comparison before JSON parsing; reject when the header is missing; every rejected delivery is audited (`webhook.signature_invalid`); dedupe on `X-GitHub-Delivery`, which GitHub keeps on redelivery (verified, D56); idempotent workflow IDs                                                                                                                                                                                 |
| Malicious repo code executing                                         | Scanners only parse. No installs, builds or hooks. Checkout (D51): host git config ignored, empty hook path and template, no LFS or submodules, only the remote protocol allowed. Sandbox: `--network none`, read-only root, read-only source mount, tmpfs `/tmp` with `noexec`, non-root user, `--cap-drop ALL`, `no-new-privileges`, PID, CPU, memory and wall-clock limits, output size cap; proven by the CI `sandbox` job (D57). The trial PC scans in the sandbox too                            |
| Hostile repo layout (symlinks to host files, huge files, deep trees)  | Checkout writes symlinks as plain files and checks file and byte limits on the tree listing before writing anything (D51); source mounted read-only in the container; scanner timeouts; the hostile-repository suite (host symlinks, a 512 MB file, deep and wide trees, odd names) runs in CI (D57)                                                                                                                                                                                                   |
| Prompt injection in code, comments, file names or scanner messages    | The model has no tools and cannot act; output is schema-validated with enum fields; untrusted content is enveloped and declared as data; one finding per request; policy rules (section 4.2) stop the model from hiding secret or critical findings; injection cases in the eval set measure resistance                                                                                                                                                                                                |
| LLM output abused in PR comments                                      | Rendered as escaped text: no raw HTML, links and images stripped (images could exfiltrate data through URLs), `@mentions` and `#refs` neutralised, length caps; patches shown in fenced `suggestion`/`diff` blocks only                                                                                                                                                                                                                                                                                |
| Secrets sent to the LLM                                               | Redaction before prompt construction (section 8.4); tested with planted secrets in every output format                                                                                                                                                                                                                                                                                                                                                                                                 |
| Secrets in logs                                                       | Log metadata only; pino redact paths as a backstop                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Over-privileged GitHub access                                         | App permissions: contents read, pull requests write, checks write (plus mandatory metadata read). Installation tokens are minted per call and scoped to the installation; git on the worker host uses one for the fetch, through an environment header, and it never enters the sandbox                                                                                                                                                                                                                |
| Cost abuse (PR spam, giant diffs)                                     | Per-installation reviews per hour (counted from audit rows) and daily USD budget from `usage_ledger` (D55); per-PR finding cap and USD cap; drafts skipped; one review per head SHA; checkout file and byte limits                                                                                                                                                                                                                                                                                     |
| Fork PRs                                                              | Reviewed with the same sandbox; no secrets or write tokens are exposed to fork code because nothing runs it. Scanned only, never triaged (D85), so a stranger's PR can't spend the installation owner's API key                                                                                                                                                                                                                                                                                        |
| MCP client pointed at sensitive paths                                 | `CODEWARDEN_MCP_ALLOWED_ROOTS` allow-list: a lexical check, then realpath on the request and on every root, and the real path (what gets scanned) must stay inside a root, so symlinks and junctions cannot escape; empty list refuses every scan; zod-validated inputs; one scan at a time per session within a session triage budget; results redacted again and marked as untrusted data for the calling agent (docs/MCP.md)                                                                        |
| Supply chain of codewarden itself                                     | Exact pins, 14-day rule, `ignore-scripts`, committed lockfile, least-privilege CI token, image digests (M6)                                                                                                                                                                                                                                                                                                                                                                                            |
| Tampering with history                                                | Append-only `audit_log`: triggers reject `UPDATE`, `DELETE` and `TRUNCATE` for every role, and the app role has `INSERT` and `SELECT` only (D49). Rows for forged webhooks, requested and rate-limited reviews, check runs, posted reviews and triage runs with model and cost (D55)                                                                                                                                                                                                                   |
| A PR author silencing findings by quoting codewarden's hidden markers | Markers count only in comments and reviews written by the App's bot; every finding still counts toward the check run while it is in the head commit (D53)                                                                                                                                                                                                                                                                                                                                              |
| A compromised host holding the App key (the trial PC)                 | Credentials live only in `.env` and a password manager and are never printed (`npm run setup:app`, D48); rotate them after a compromise (a file infector was found on 2026-11-25); scanner and tool binaries are checked before use; long term, a hosted worker with a secret store (M8)                                                                                                                                                                                                               |
| A leaked smee.io channel URL (trial relay, D37)                       | It exposes delivery metadata, not code, and can't forge deliveries because the receiver checks every signature; renew the channel (docs/GITHUB_APP.md)                                                                                                                                                                                                                                                                                                                                                 |
| A leaked dispatch token or forged dispatch inputs (hosted mode, D80)  | The fine-grained token has Actions read and write on the codewarden repository only: it can start, cancel or delete runs there, not read code or secrets. Dispatched inputs are validated with zod before use and reach shell steps only through `env:`; a forged dispatch can at most review a PR of an installed repository again (bounded by the review caps), and the review is posted with the App's own credentials from repository secrets. Revoke the token on GitHub and replace it on Vercel |

### 8.3 Data handling

Code snippets sent to the Claude API are subject to Anthropic's data-retention terms for the
account in use; the README and App description must say so plainly. codewarden stores no source
code, only finding metadata and short redacted snippets.

### 8.4 Secret redaction

Before any text leaves for the LLM: (1) every gitleaks match in the scanned files is replaced by
`[REDACTED:<rule>:<digest>]`, where the digest is the first 6 hex characters of sha256 over
`["codewarden-secret/v1", value]` (D27); (2) generic detectors catch PEM private key blocks,
AWS access keys, GitHub tokens (`ghp_`, `github_pat_`, `ghs_`), Anthropic keys (`sk-ant-`), JWTs,
connection strings with passwords, and high-entropy values assigned to secret-looking names.
Redaction is idempotent and covered by tests that plant fake secrets (assembled at runtime so
codewarden's own secret scanning stays quiet). As built (D31): known values go first, longest
first; a PEM block cut off before its END line is still removed; every pattern runs in linear
time; and `buildFindings` redacts titles, messages and SAST snippets (before fingerprinting), so
no finding holds a detectable secret.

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
3. **Semgrep on Windows.** Resolved 2026-11-24: Semgrep 1.184.0 runs natively on Windows from a
   Python virtual environment (docs/SETUP.md), with two dependency adjustments for Python 3.15.
   Gitleaks and OSV-Scanner build with Go locally.
4. **Structured outputs + fallbacks.** Answered (D36): `fallbacks` exists only on the beta
   params in SDK 1.6.0, so triage uses `client.beta.messages.create`. Answered for constraints: types, enums, required
   keys and `additionalProperties: false` are enforced; string and numeric bounds are not (the
   SDK strips them and checks client-side), per the Claude API reference (D33).
5. **Cheaper models on security content.** Haiku 5.5 and Sonnet 5.5 refusal rates and recall on
   this task are unknown until measured.
6. **Per-finding vs per-PR prompts.** Decide by eval (F1 and cost).
7. **Hosting the sandbox.** Many PaaS hosts don't offer a Docker daemon inside an app container.
   Options for M8: a small VM with Docker, launching a separate machine per scan through the
   host's API, or a different isolation layer. Decide in M8 with current free tiers. (Vercel is
   ruled out for the worker and sandbox; see §13.)
8. **Feedback signals.** Confirm that GitHub sends no webhook for reactions; size the polling
   interval against API rate limits.
9. **Temporal and Postgres from a Vercel function.** Confirm in M4 that `@temporalio/client`
   (gRPC) can start a workflow on Temporal Cloud from a Node.js Vercel function within the
   webhook timeout, and pick a Postgres driver that suits short-lived functions (Neon's pooled
   connection string or its serverless driver).
10. **Suppressions inside the scanned repo.** The scanned code is attacker-controlled, and each
    scanner may read configuration or suppressions from it: Semgrep `.semgrepignore` and
    `nosemgrep` comments; gitleaks `.gitleaks.toml`, `.gitleaksignore` and `gitleaks:allow`
    comments; OSV-Scanner `osv-scanner.toml` ignore entries. A PR could add one to hide its own
    finding. Policy (D26): PR scans ignore in-repo suppressions, which costs no noise because only
    changed lines are reported. Semgrep: `--disable-nosem`, and the worker deletes
    `.semgrepignore` from its checkout (no flag ignores it). gitleaks (D27): always `--config`
    (otherwise a repo `.gitleaks.toml` is loaded), `--ignore-gitleaks-allow`, and the checkout
    deletes `.gitleaksignore` (read from the scanned directory whatever `-i` says). OSV-Scanner
    (D28): always `--config` with an empty vendored file (a repo `osv-scanner.toml` can ignore
    advisories), `--no-ignore` (`.gitignore` must not hide a lockfile, D44) and
    `--no-call-analysis=all`. Flags confirmed in
    the pinned versions' help: Semgrep `--disable-nosem`; gitleaks `--ignore-gitleaks-allow`,
    `-c/--config`, and `-i/--gitleaks-ignore-path` (default `.`, so the working directory's
    `.gitleaksignore` applies); OSV-Scanner `--config` (overrides any config file). Still to
    verify: whether Semgrep can be told to ignore a repo's `.semgrepignore`, and whether gitleaks
    reads a `.gitleaks.toml` from the scanned directory when `--config` is absent. Also: never
    enable OSV-Scanner `--call-analysis`, whose help says it can run build scripts.

## 13. Deployment

Decision and alternatives: DECISIONS D21.

### 13.1 What runs where

| Part                                           | Host                                                   | Status                                                                     |
| ---------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------- |
| Webhook receiver (`apps/github-app`, Hono)     | Vercel, one Node.js function, project `codewarden`     | Live at https://codewarden-theta.vercel.app since 2026-11-23 (health only) |
| Worker (`apps/worker`, Temporal worker)        | Container host: Fly.io or Railway, or a small VM       | M8 (task 8.1)                                                              |
| Scanner sandbox (`docker/scanners.Dockerfile`) | Same host as the worker; needs a Docker daemon (§12.7) | M6 image, M8 hosting                                                       |
| Hosted mode: one review per run (`review.yml`) | GitHub Actions runner in the codewarden repo (§13.4)   | Built 2026-11-28 (D80); off until the App's webhook URL points at Vercel   |
| Hosted mode: feedback and reactions (D83)      | `feedback.yml`, `reactions.yml` runners (§13.4)        | Built 2026-11-28 (D83)                                                     |
| Temporal                                       | Temporal Cloud (or self-hosted on the worker's VM)     | M4 dev server locally, M8 in production                                    |
| Postgres                                       | Neon                                                   | M4                                                                         |
| CLI, MCP server                                | The user's machine                                     | Not hosted                                                                 |
| Evals                                          | CI (replay) and local runs (live)                      | M3                                                                         |

**Why the worker and the sandbox can't run on Vercel.** Vercel runs request/response functions
with time limits. The worker is a long-running process that polls a Temporal task queue, and a
review can take minutes. The sandbox needs `docker run` with its isolation flags, and Vercel
functions have no Docker daemon. Both therefore wait for a container host in M8.

### 13.2 The receiver on Vercel

- **Build:** project root directory `apps/github-app` (Node 24.x). `apps/github-app/vercel.json`
  selects the Hono preset, installs with `npm ci` at the repo root (npm workspaces), builds with
  `npm run build:github-app` (`tsc -b` for `core` and `github-app`) and sets the output
  directory to `dist`. The preset serves the default export of `dist/server.js` as one function.
  Vercel only traces the compiled JavaScript; it never compiles our TypeScript with its own
  settings. Compiled files are not served as static assets (checked: `/server.js` is a 404).
- **Routes:** `GET /` (what the service is, "in development"), `GET /healthz`
  (`{"status":"ok","webhooks":"configured"|"not configured"}`), `POST /webhooks`. Unknown routes
  return 404. Responses never contain configuration or environment values.
- **Configuration states** (`loadReceiverConfig`, read once per cold start):

  | App credentials set                                                   | `/healthz` | `POST /webhooks`                                  |
  | --------------------------------------------------------------------- | ---------- | ------------------------------------------------- |
  | None (today: the App isn't registered)                                | 200        | 503 "webhooks are not configured"                 |
  | All three, valid                                                      | 200        | 401 without a valid signature; 501 until task 4.2 |
  | Some, or invalid (fails closed with a `ConfigError` naming variables) | 500        | 500                                               |

  There is no setting that serves webhooks without signature verification.

- **Signature verification:** HMAC-SHA256 of the raw request bytes with the webhook secret,
  compared in constant time against `X-Hub-Signature-256`, before anything parses the body
  (`signature.ts`, tested against GitHub's documented test vector).
- **Serverless limits:** keep the handler to verify → dedupe → start the workflow → 202, well
  inside GitHub's 10 s webhook timeout; no background work after responding and no local state.
  Vercel rejects request bodies over 4.5 MB, while GitHub caps payloads at 25 MB (verify both in
  M4 and decide how oversized deliveries are recorded). Node.js runtime only (`node:crypto`,
  Temporal's gRPC client); see §12.9.
- **Environment variables:** none are set today. When the App is registered, add
  `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET` as sensitive production
  variables, then `DATABASE_URL` and the `TEMPORAL_*` variables in M4. Hosted mode (§13.4)
  adds `CODEWARDEN_REVIEW_BACKEND=actions`, `CODEWARDEN_DISPATCH_TOKEN` (sensitive) and
  `CODEWARDEN_DISPATCH_REPO`; with `DATABASE_URL`, the Vercel entry dedupes, rate-limits and
  audits in Postgres on one connection per function instance. Preview deployments get no
  App credentials (they sit behind Vercel Authentication, so GitHub couldn't reach them anyway).

### 13.3 Continuous deployment

All in `.github/workflows/ci.yml`:

```mermaid
flowchart LR
  E[push to main / pull request] --> C[check: format, lint, typecheck, build, test]
  C --> T{VERCEL_TOKEN available?}
  T -- no --> S[notice, deploy skipped, CI green]
  T -- yes, PR --> P[deploy-preview: pull, build, deploy --prebuilt]
  T -- yes, main --> D[deploy-production: pull, build --prod, deploy --prebuilt --prod]
  D --> H[smoke check: GET /healthz = 200]
```

- Deploy jobs `need` every check job, so nothing deploys unless CI passed, and they build the
  same commit CI tested.
- Previews: environment `preview` with the deployment URL; a newer push to the PR cancels the
  older run. Production: environment `production` with the production URL; runs on `main` queue
  (never cancelled mid-deploy) and the job has its own `vercel-production` concurrency group.
- The Vercel project has no Git connection and `vercel.json` disables Git deployments, so a
  commit is deployed exactly once, by Actions. The Vercel CLI version is pinned (`VERCEL_CLI`).
- Deployment Protection: Vercel's default Standard Protection puts previews and per-deployment
  URLs behind Vercel Authentication; the production domain is public (checked with curl).
- On pushes to `main`, after the sandbox suites pass, `publish-sandbox-image` pushes the
  scanner image to `ghcr.io/<owner>/codewarden-scanners` (tags: the commit SHA and `main`) for
  the hosted mode. It is its own job so that a token able to write packages never exists in a
  pull-request run.

### 13.4 Hosted mode: Vercel and GitHub Actions (D80, D83)

Reviews while Jagrat's PC is off, on free services only. Temporal and the long-running worker
are replaced by one GitHub Actions run per review; the receiver's path is unchanged up to the
point where it would start a workflow.

```mermaid
sequenceDiagram
  autonumber
  participant GH as GitHub
  participant V as Vercel receiver
  participant DB as Neon Postgres
  participant A as Actions (review.yml)
  participant SB as Sandbox (Docker on the runner)
  GH->>V: POST /webhooks (pull_request)
  V->>V: verify X-Hub-Signature-256 on the raw body
  V->>DB: dedupe delivery, hourly limit, audit review.requested
  V->>A: POST .../actions/workflows/review.yml/dispatches (ref main, 10 string inputs)
  A-->>V: 204
  V-->>GH: 202 Accepted
  A->>A: npm ci, pull ghcr.io/<owner>/codewarden-scanners:main, OSV database (weekly cache)
  A->>GH: reviewCompleted? then create check run (in_progress)
  A->>GH: checkout base and head (installation token, isolated git)
  A->>SB: docker run --network none --read-only ... (three scanners)
  opt triage credentials set
    A->>DB: reserve and settle spend (triage_spend, advisory lock)
  end
  A->>GH: PR review, check run completed
  A->>DB: audit rows, usage ledger
```

- **Switch:** `CODEWARDEN_REVIEW_BACKEND=temporal|actions` (default `temporal`, the PC trial).
  With `actions`, the receiver dispatches with a fine-grained token
  (`CODEWARDEN_DISPATCH_TOKEN`, Actions read and write on the codewarden repository only) to
  `CODEWARDEN_DISPATCH_REPO`. The App's permissions don't change.
- **Inputs:** the review request as 10 strings, validated with the same zod schema by the
  receiver before sending and by the runner before use; they reach shell steps only through
  `env:`.
- **Runner:** `npm run review:once` runs the workflow's activities in order with the workflow's
  attempt counts, concludes the check run `neutral` on failure and exits non-zero. It requires
  `CODEWARDEN_SANDBOX=docker`. A finished review for the same commit is not repeated (checked on
  the App's own check run), and the workflow's concurrency group runs one review per (repository,
  PR, head commit) at a time.
- **Spend:** a lifetime cap (D77) on a fresh runner uses the Postgres ledger
  (`triage_spend`, append-only, reserve under an advisory lock), seeded once from the PC's file
  ledger by `npm run ledger:import-file`; until seeded, paid calls are refused. Without
  `DATABASE_URL`, capped triage refuses to start.
- **Feedback replies (D83):** a verified `/codewarden fp|tp` reply is deduped and audited as
  before, then dispatched to `feedback.yml` with the same token: 10 string inputs (the replying
  user travels as `<id>:<login>`), validated by `FeedbackDispatchInputsSchema` on both sides; the
  reason must be free of control characters. The run executes `npm run feedback:once`, which
  calls the worker's `recordFeedback` activity with its Temporal retry policy (6 attempts) and
  needs `DATABASE_URL`. A redelivered or duplicated dispatch finds the reply stored and only adds
  the (idempotent) reaction again; the workflow's concurrency group is per reply.
- **Reaction poll (D83):** `reactions.yml` runs `npm run reactions:once` on `schedule`
  (`17 * * * *`, UTC) and `workflow_dispatch`, in one concurrency group: the worker's
  `pollFeedbackReactions` activity once (3 attempts), over PRs with `review.posted` audit rows in
  Neon from the last 14 days. With `CODEWARDEN_REVIEW_BACKEND=actions` the worker neither starts
  the Temporal cron nor polls. GitHub may delay or drop scheduled runs under load and disables
  schedules in public repositories after 60 days without activity; each run is billed as at
  least one minute (about 720 a month hourly).
- **Workflows:** `permissions: contents: read` only, the same pinned action SHAs as `review.yml`,
  inputs only through `env:`, timeouts (10 and 20 minutes), no Docker.
- **Rollback:** point the App's webhook URL back at the smee.io channel and start the PC
  processes (docs/GITHUB_APP.md); optionally `gh workflow disable reactions.yml`.
