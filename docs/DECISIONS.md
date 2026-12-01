# Decisions

ADR-lite log. Newest entries go at the bottom. Each entry gives the date, the decision, the
alternatives considered, and why. Don't change a decision without adding a new entry that
supersedes it.

---

## D1. TypeScript (strict) on Node 24, npm workspaces monorepo

- **Date:** 2026-11-23
- **Decision:** One repo, npm workspaces: `packages/core`, `packages/cli`, `packages/mcp-server`,
  `apps/github-app`, `apps/worker`, `evals`. Node 24 (`.nvmrc` pins 24.22.1). ESM only
  (`"type": "module"`).
- **Alternatives:** pnpm or Turborepo/Nx workspaces; separate repos per component; Python for
  the security tooling.
- **Why:** pnpm is not installed on the dev machine and npm workspaces are enough for six packages.
  One language across CLI, MCP server, GitHub App and worker lets the finding model, prompts and
  schemas live once in `core`. The Anthropic TypeScript SDK, Octokit, Temporal and the MCP SDK are
  all first-class in TypeScript.

## D2. TypeScript 6.0.3, not 7.0.2

- **Date:** 2026-11-23
- **Decision:** Pin `typescript@6.0.3`.
- **Alternatives:** `typescript@7.0.2` (the native Go compiler, published 2026-07-08).
- **Why:** `typescript-eslint@8.72.1` (newest allowed by the 14-day rule) declares the peer range
  `typescript >=4.8.4 <6.1.0`. Typed linting is part of the quality bar, so the compiler follows
  the linter. Revisit when typescript-eslint supports TS 7.

## D3. Build with project references; typecheck and test from source

- **Date:** 2026-11-23
- **Decision:**
  - `npm run build` runs `tsc -b tsconfig.build.json`. Each package has a composite
    `tsconfig.build.json` (src only, tests excluded) that references its workspace dependencies.
  - Each package's `exports` lists a custom condition `"codewarden-source": "./src/index.ts"`
    before `types`/`default`. The root `tsconfig.json` (noEmit) sets
    `customConditions: ["codewarden-source"]` and typechecks every source, test and config file in
    one pass without building first.
  - Vitest aliases `@codewarden/core` to its source. `npm run dev:cli` runs
    `tsx --conditions=codewarden-source`, so dev runs need no build either.
  - Node at runtime ignores the unknown condition and loads `dist/`.
- **Alternatives:** tsup/tsdown bundling; TS path aliases; building before every test run.
- **Why:** No bundler to configure or trust, tests typechecked alongside code, no stale `dist/`
  during development, and the published shape (`dist/` + `.d.ts`) is what plain `tsc` emits.

## D4. Claude via the official TypeScript SDK; model defaults and configurability

- **Date:** 2026-11-23
- **Decision:** `@anthropic-ai/sdk@1.6.0`. Defaults, all overridable by environment variables
  (`packages/core/src/config.ts`) and therefore by the eval harness:
  - Triage: `claude-opus-5-5` (the most capable current Opus; $4 / $20 per million input/output
    tokens) at `output_config.effort: "high"`. Opus 5.5 defaults to `medium` when effort is unset,
    so codewarden always sets it explicitly.
  - Fast model: `claude-haiku-5-5` for PR summaries and cascade experiments.
  - Judge model: `claude-sonnet-5-5` for rubric grading of suggested fixes in evals.
- **Alternatives:** raw HTTP; an OpenAI-compatible shim; LangChain-style frameworks; Fable 5.2
  (more capable but $8 / $40, and only worth it if evals show a gain).
- **Why:** The SDK provides typed errors, retries, `messages.parse` with zod, prompt caching,
  batches and token counting. Making every model choice configurable is what lets the eval
  harness report precision against cost per model. SDK 1.x sends API version `2026-10-21`, where
  sampling parameters (`temperature` etc.) are rejected, so evals must handle non-determinism by
  repetition rather than temperature 0.

## D5. Structured output with `messages.parse` + zod, never forced tool use

- **Date:** 2026-11-23
- **Decision:** Triage verdicts come back through `client.messages.parse` with
  `output_config.format = zodOutputFormat(TriageVerdictSchema)` (from
  `@anthropic-ai/sdk/helpers/zod`), then pass a second zod validation of our own limits.
- **Alternatives:** forced `tool_choice`; free-text JSON with regex extraction.
- **Why:** Forced `tool_choice` (`any`/`tool`) returns a 400 on Claude Opus 5.5 and Sonnet 5.5.
  Structured outputs constrain the response to the schema. The second validation enforces limits
  the API schema subset may not express (lengths, patch scope). Verify in M2 which JSON Schema
  constraints the API enforces and which the SDK helper strips.

## D6. The triage model gets no tools

- **Date:** 2026-11-23
- **Decision:** Triage requests declare no tools and no server tools. Every action (posting
  comments, check runs, labels) is a deterministic code path that consumes validated verdicts.
- **Alternatives:** an agentic triager that can read more files or run code.
- **Why:** Repo content is attacker-controlled. If the model can't act, a prompt injection can at
  worst change a verdict, and verdicts are bounded by schema and policy (see ARCHITECTURE.md §8).
  More context, if evals show it helps, is fetched deterministically before the call.

## D7. One request per finding, with a two-level cache layout

- **Date:** 2026-11-23
- **Decision:** Triage each finding in its own request. Cache breakpoint 1 covers the frozen system
  prompt (instructions, rubric, examples; must be at least 512 tokens to cache on Opus 5.5).
  Breakpoint 2 covers the PR-level context shared by all findings of that PR. The finding itself
  comes after the last breakpoint.
- **Alternatives:** one request for all findings in a PR.
- **Why:** Isolation (an injection planted near one finding cannot steer verdicts on the others),
  simpler retries, and parallelism. Caching recovers most of the repeated-prefix cost. The eval
  harness will compare it with a batched-per-PR prompt variant on cost and F1.

## D8. Refusals are an expected outcome

- **Date:** 2026-11-23
- **Decision:** Check `stop_reason === "refusal"` before reading content. On the Claude API, opt into
  server-side fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`). Findings
  whose triage is refused become `needs_human`, never silently dropped. Refusal rate is an eval
  metric. The Batch API can't use `fallbacks`, so refused batch items are re-run synchronously.
- **Why:** Security analysis can trip the cyber safety classifiers. Haiku 5.5 has no server-side
  fallback. Verify in M2 that SDK 1.6.0 exposes `fallbacks` on the call path we use.

## D9. CI eval gate replays recorded responses

- **Date:** 2026-11-23
- **Decision:** Recordings live in `evals/recordings/`, keyed by a hash of (model, effort, prompt
  version, rendered request). `npm run eval` replays them offline and fails on a missing recording
  or a metric below `evals/baseline.json`. `npm run eval -- --live` makes paid calls;
  `--live --record` refreshes recordings; `--live --batch` uses the Message Batches API (50% cost).
- **Alternatives:** live calls in CI with a key; no gate.
- **Why:** CI must not spend money or hold an API key. A replay gate catches regressions in
  parsing, prompt construction and metric code, and forces a deliberate re-record whenever a prompt
  changes. Honest limit: it can't detect model drift; scheduled live runs do that.

## D10. zod 4 for every boundary

- **Date:** 2026-11-23
- **Decision:** `zod@4.6.7` validates environment config, SARIF input, LLM output, MCP tool inputs,
  webhook payload subsets and eval datasets.
- **Why:** One validation library across packages; the Anthropic SDK's zod helper accepts zod
  `^3.25 || ^4`.

## D11. commander for the CLI

- **Date:** 2026-11-23
- **Decision:** `commander@15.1.0`.
- **Alternatives:** yargs, citty, cac, clipanion, oclif.
- **Why:** Zero runtime dependencies, mature, typed, supports subcommands, custom argument parsers
  and `exitOverride()` for testing. oclif is too heavy for one or two commands.

## D12. SARIF types from @types/sarif plus runtime validation

- **Date:** 2026-11-23
- **Decision:** `@types/sarif@2.1.7` for static types; a zod schema validates the subset of SARIF
  2.1.0 we read at runtime.
- **Why:** It is the maintained DefinitelyTyped package (DefinitelyTyped metadata updated
  2026-10). Its last publish was 2023-11-07, which is fine because SARIF 2.1.0 is a frozen OASIS
  standard. Scanner output is untrusted input, so types alone are not enough.

## D13. pino with redaction

- **Date:** 2026-11-23
- **Decision:** `pino@10.4.0`, created through `createLogger()` in core with redact paths for keys,
  tokens and secrets. Log metadata (model, tokens, cost, latency, finding ID), never code or
  prompt content.
- **Why:** Fast structured JSON logs, and the redaction is defence in depth for a tool that
  handles secrets.

## D14. Tooling versions

- **Date:** 2026-11-23
- **Decision:** `eslint@10.14.0` (flat config via `defineConfig`), `@eslint/js@10.0.1`,
  `typescript-eslint@8.72.1` with `strictTypeChecked` + `stylisticTypeChecked`,
  `prettier@3.9.10`, `vitest@5.1.0` (installs `vite@8.3.6`), `tsx@4.23.15`,
  `@types/node@24.19.2` (matches the Node 24 runtime, not the newer `@types/node@26`).
- **Why:** Newest versions allowed by the 14-day rule that are mutually compatible.
  `tseslint.config()` is deprecated in favour of ESLint's `defineConfig()`.

## D15. Supply-chain posture for codewarden itself

- **Date:** 2026-11-23
- **Decision:** `.npmrc` sets `save-exact=true` and `ignore-scripts=true`. Every install passes
  `--before=<today minus 14 days>`. The lockfile is committed and CI uses `npm ci`. Root `overrides`
  pins `minimatch@11.0.5`, because eslint 10.14.0 and typescript-eslint 8.72.1 pull
  `minimatch@10.2.6`, which is affected by GHSA-g3hv-75wg-m249 (DoS, fixed in 11.0.1). The
  upstream fixes (eslint 10.15.0, typescript-eslint 8.73.0) are newer than 14 days. Remove the
  override once those versions are allowed. (Done 2026-12-01: eslint 10.15.0 and typescript-eslint
  8.73.0 installed with `--before=2026-11-17`; they resolve `minimatch@11.0.5` on their own, so the
  override is gone and `npm audit` reports no vulnerability.)
- **Why:** A security reviewer must not be the weak link. No current dependency needs an install
  script (esbuild and rolldown ship platform binaries as optional dependencies).

## D16. Write our own unified-diff parser (M1)

- **Date:** 2026-11-23
- **Decision:** `core` will parse unified diffs itself; only file paths and added/changed line
  ranges are needed.
- **Alternatives:** `parse-diff`, `gitdiff-parser`.
- **Why:** Small, well-specified format; fewer dependencies in a security tool; we need exact
  control over renames, CRLF and malformed input. Revisit if edge cases pile up.

## D17. Scanners: Semgrep CE, gitleaks, OSV-Scanner, run in a Docker sandbox

- **Date:** 2026-11-23
- **Decision:** Semgrep 1.184.0 (official `semgrep/semgrep:<v>-nonroot` image), gitleaks v8.30.1
  and OSV-Scanner v2.7.0 (built from source with Go 1.27.3 in a builder stage). Scanners are
  parsers, never executors: no `npm install`, no builds, no git hooks. Production requires the
  Docker sandbox (no network, read-only filesystem, non-root, CPU/memory/PID/time limits). A
  local-exec mode exists for development and the worker config refuses it when
  `NODE_ENV=production`.
- **Alternatives:** Opengrep (open fork of Semgrep CE, v1.33.1); CodeQL (heavier, licence limits
  on private repos); Trivy for dependencies; gVisor or Firecracker for isolation.
- **Why:** These three cover SAST, vulnerable dependencies and secrets, all emit SARIF, and all are
  free. Docker isolation is enough for parse-only tools. Open question: Semgrep registry rule
  licensing for a hosted service (see ARCHITECTURE.md §12).

## D18. Temporal for the review workflow (M4)

- **Date:** 2026-11-23
- **Decision:** Temporal TypeScript SDK worker with a `reviewPullRequest` workflow. The workflow
  ID is `review:{repoId}:{prNumber}:{headSha}`.
- **Alternatives:** Inngest (Jagrat has used it in MeetAI), BullMQ on Redis, a plain queue.
- **Why:** Durable execution, per-activity timeouts and retries, idempotent workflow IDs (webhook
  redelivery can't double-review) and a UI to inspect stuck reviews. It needs a Temporal server
  (dev server locally, Temporal Cloud or self-hosted in production).

## D19. Hono, Octokit, Drizzle and Postgres (M4)

- **Date:** 2026-11-23
- **Decision:** Hono on Node for the webhook receiver; `@octokit/app` + `@octokit/webhooks` for
  auth and signature verification; Drizzle ORM on Postgres (Neon in production,
  docker-compose locally). Installed when M4 starts, so the versions are fresh.
- **Why:** Hono is small and gives raw-body access for HMAC verification. Octokit is GitHub's
  official SDK. Drizzle keeps SQL visible and typed. Neon is already in use.

## D20. Deferred dependencies

- **Date:** 2026-11-23
- **Decision:** Install at the start of their milestone, under the 14-day rule: Octokit, Hono,
  Temporal, Drizzle and the Postgres driver (M4); `@modelcontextprotocol/sdk` (M5); Next.js (M7,
  optional). See PLAN.md.
- **Why:** Installing them now would make them stale by the time they're used.

## D21. Webhook receiver on Vercel, deployed by GitHub Actions after CI; worker and sandbox elsewhere

- **Date:** 2026-11-23
- **Decision:**
  - Only `apps/github-app` (the Hono webhook receiver) runs on Vercel: project `codewarden` in
    scope `jagrat-aroras-projects`, production URL https://codewarden-theta.vercel.app. It uses
    Vercel's Hono preset with root directory `apps/github-app`, `npm ci` at the repo root, a
    `tsc -b` build of `core` and `github-app`, and output directory `dist`, so Vercel serves the
    compiled `dist/server.js` and never compiles our TypeScript itself.
  - The Temporal worker and the Docker scanner sandbox stay planned for a container host (Fly.io
    or Railway, or a small VM with Docker) plus Temporal Cloud in M8. Postgres stays on Neon.
  - CD lives in the existing `ci.yml`: `deploy-preview` (pull requests) and `deploy-production`
    (pushes to `main`) `need` the check job and run `vercel pull` → `vercel build` →
    `vercel deploy --prebuilt`, then production gets a `/healthz` smoke check. A small job turns
    "is `VERCEL_TOKEN` set?" into an output, so without the secret the deploy jobs skip with a
    notice and CI stays green. Vercel CLI pinned at `vercel@65.12.1` (published 2026-11-06).
  - The Vercel project has no Git connection, and `vercel.json` sets
    `git.deploymentEnabled: false`, so only Actions deploys.
  - With no App credentials the receiver still starts: `/healthz` is 200 and `POST /webhooks` is 503. Any credential present switches to the strict loader, so a partial setup fails closed.
    Signature verification has no bypass.
  - `hono@4.13.17` (published 2026-11-07) is installed now rather than at the start of M4
    (supersedes D20 for Hono only). Signature verification uses `node:crypto` (HMAC-SHA256,
    `timingSafeEqual`) instead of `@octokit/webhooks`, since Node already does it (refines D19;
    Octokit may still provide event types and API calls in M4).
- **Alternatives:**
  - Vercel's Git integration: it would deploy before CI passes, deploy a second time next to
    Actions, and skip co-authored commits on the Hobby plan.
  - A separate `deploy.yml` triggered by `workflow_run`: it runs in the default branch's context
    with secrets, which is risky for PR code and makes PR previews awkward to attach to the PR.
    Jobs in `ci.yml` get `needs:` and fork PRs simply see no secret.
  - An `api/` directory function with rewrites: it works, but the preset gives root paths
    (`/healthz`, `/webhooks`) without rewrites.
  - Hosting the receiver with the worker in M8: it delays a public endpoint, and the receiver is
    request/response work that suits a function.
- **Why:** The receiver's job (verify, dedupe, start a workflow, answer 202) fits a serverless
  function, so it can be live now and become the App's webhook URL in M4. Building in Actions
  ships exactly what CI tested. The long-running worker and the Docker sandbox can't run on
  Vercel at all (ARCHITECTURE §13.1).

## D22. Finding model: a category union with line-independent fingerprints

- **Date:** 2026-11-24
- **Decision:**
  - `FindingSchema` (`core/src/finding.ts`) is a zod discriminated union on `category`, built from
    strict objects: a `secret` finding always carries `secret`, a `dependency` finding always
    carries `dependency`, and no other finding carries either. Tools per category: `sast` from
    Semgrep; `secret` from gitleaks or Semgrep; `dependency` from OSV-Scanner.
  - Finding ID: the first 32 hex characters (128 bits) of sha256 over
    `JSON.stringify(['codewarden-finding/v1', tool, ruleId, path, content, occurrence])`.
    `content` is the matched code with whitespace collapsed and NFC applied (SAST), the secret's
    digest prefix (secrets: never the raw text or the line holding it), or the package's
    ecosystem, name and version (dependencies; the advisory is the rule ID). Line numbers are not
    an input. Findings with identical inputs are numbered (`occurrence`) in position order. A
    known-answer test pins the scheme; changing it means bumping the version tag.
  - Adapters create findings only through `buildFindings(drafts)`. It strips control characters
    (including ESC) and Unicode bidi controls from scanner text, caps lengths by truncating, and
    normalises CWE (`CWE-89`) and OWASP (`A03:2021`) tags, dropping tags it can't read. So a
    finding is never lost over its metadata. Drafts that still fail (unsafe path, impossible
    lines) come back in `rejected` with field names and reasons, never values, for the caller to
    count and report.
  - Paths are repo-relative and `/`-separated, with no absolute or drive prefix, empty segments,
    or `.`/`..` segments (`\` also counts as a separator for the dot check, because Windows treats
    it as one). Other characters are allowed, so renderers must escape paths.
- **Alternatives:**
  - Optional `secret` and `dependency` fields, as first sketched in ARCHITECTURE §4.1: this
    allows a secret finding with no redacted match.
  - Line numbers in the fingerprint: IDs would change whenever code above the finding moves, so PR
    comments, feedback (M7) and eval labels (M3) would lose track of their finding.
  - Hashing the raw line for secrets: the ID would become a hash of the secret, which can be
    brute-forced for weak passwords.
  - Rejecting unusual file names (control characters, bidi marks): a repo could then hide
    findings just by naming files oddly.
- **Why:** A stable ID is what links one finding across pushes to its PR comment, its feedback
  and its eval label. The union makes invalid combinations unrepresentable for every consumer.
  128 bits makes accidental collisions negligible, and 32 characters is still short enough for
  comment markers and the MCP `explain_finding` input.

## D23. One severity table; unknown labels are left to the adapter

- **Date:** 2026-11-24
- **Decision:** `core/src/severity.ts` holds the five-level scale (`critical` > `high` > `medium` >
  `low` > `info`), its ordering for `--fail-on`, and `SEVERITY_MAPPING`:
  - SARIF level: `error` → high, `warning` → medium, `note` → low, `none` → info. A missing level
    falls back to `warning`, as SARIF does.
  - Semgrep: `CRITICAL`/`HIGH`/`MEDIUM`/`LOW`, plus the legacy labels `ERROR` → high, `WARNING` →
    medium, `INFO` → low.
  - CVSS base score: the FIRST qualitative bands (9.0+ critical, 7.0+ high, 4.0+ medium, above 0
    low, 0 info).
  - GHSA labels as they appear in OSV records: `MODERATE` → medium.
  - gitleaks: always `high`.

  Label lookups ignore case, match only the table's own keys (so `constructor` doesn't resolve)
  and return `undefined` for unknown labels or scores outside 0 to 10. Each adapter then chooses
  and documents its own fallback.

- **Alternatives:** severity constants inside each adapter; secrets as `critical`.
- **Why:** One table is reviewable in one place and tested per scanner. Secrets are `high` rather
  than `critical` because a committed secret's impact depends on what it unlocks. They can't be
  dismissed by triage anyway (ARCHITECTURE §4.2), and a `--fail-on high` gate catches them. The
  Semgrep and GHSA rows still need checking against the pinned scanners in tasks 1.4 and 1.6.

## D24. SARIF reader: layered validation, scan-root-relative paths, findings kept over metadata

- **Date:** 2026-11-24
- **Decision:** `readSarif(text, { root })` in `core/src/sarif.ts`:
  - Validates in layers: the log envelope, then each run, then each result and each rule on its
    own. Only text that is not a SARIF 2.1.0 log throws (`SarifError`). A malformed run or result
    is skipped with a value-free reason (`describeIssues`), and a malformed rule only loses its
    metadata. The full `SarifLogSchema` is exported for validating codewarden's own SARIF output,
    and a type test checks the schemas against `@types/sarif`.
  - Only results of kind `fail` (or no kind) become records. The level is the result's, else the
    rule's `defaultConfiguration.level`, else `warning`.
  - Paths are resolved through `uriBaseId` chains (an undeclared base such as `%SRCROOT%` means
    the scan root), artifact indexes, `file://` URIs and percent-encoding, by our own parser so
    Windows and Linux agree. Anything outside the root, on a remote host or with a non-file
    scheme is refused. A Windows root (`C:\...`) compares case-insensitively and treats `\` as a
    separator; on a POSIX root `\` stays a literal file-name character.
  - An inconsistent region (end before start, reversed columns on one line) keeps the finding at
    its start line and drops the columns. A missing region means the whole file (line 1,
    `wholeFile: true`).
  - At most 20,000 results are read per log by default; the rest are counted as `truncated`.
  - Text cleaning moved to `core/src/text.ts`, shared with `finding.ts`. Its unsafe-character
    table is numeric code point ranges, so no invisible character appears in source, and a repo
    test rejects any Unicode format character (category Cf) in source and docs outside fixtures.
- **Alternatives:** validating the whole log with one schema (one bad result would lose every
  finding); `url.fileURLToPath` (its output depends on the OS running it); dropping results with
  inconsistent regions.
- **Why:** Scanner output describes attacker-controlled code, so it gets the same treatment as
  any untrusted input, but a reviewer that silently drops findings is easy to evade. Every
  skipped result is counted so a report can say so. The Cf test exists because an editing step
  once turned `\u` escapes into literal invisible characters in this repo's source; that is
  exactly the Trojan Source pattern codewarden is meant to catch.

## D25. Fixture project, codewarden's own Semgrep rules, a planted secret, captured real output

- **Date:** 2026-11-24
- **Decision:**
  - `packages/core/src/fixtures/vulnerable-app/` is a small Node `http` app with labelled true
    positives (SQL injection, command injection, lodash template injection), one deliberate false
    positive (a constant concatenated into SQL), one safe parameterised query, and `lodash@4.17.20`
    pinned in a hand-written lockfile that is never installed.
  - Semgrep runs codewarden's own rules (`packages/core/rules/semgrep/javascript.yml`, MIT): three
    taint rules and one pattern rule. Scans use `--no-rewrite-rule-ids` so rule IDs don't depend
    on where the rules file lives (Semgrep rewrites them by default; confirmed in its help).
  - The fake secret is a GitHub-style token derived from a fixed phrase and assembled at runtime
    (`src/test-support/fixture-secret.ts`). `npm run fixtures:plant` writes it into a gitignored
    file; committed outputs carry `__CODEWARDEN_FIXTURE_SECRET__` instead, and tests swap it back
    in memory.
  - `npm run fixtures:capture` runs the pinned scanners with argument arrays (no shell), replaces
    the token and the machine's absolute scan root (with `C:/scan-root`), refuses to write a file
    in which either survives, and records date, platform, versions and arguments in
    `capture.json`. Output from 2026-11-24 is committed under `src/fixtures/scanner-output/`.
  - Test-only helpers live in `src/test-support/`, which is typechecked and linted but excluded
    from the package build.
  - Refines D23: Semgrep's SARIF carries only the SARIF level (`CRITICAL` and `ERROR` → `error`,
    `LOW` → `note`), so `severityFromSemgrep` applies only where the rule's own label is
    available (Semgrep JSON output or the rules file). Task 1.4 chooses.
- **Alternatives:** Semgrep registry rules (need the network, licence for a hosted service
  undecided, ARCHITECTURE §12.1); OWASP Juice Shop as the fixture (too big for unit tests; it is
  the eval source in M3); committing the secret (GitHub push protection and our own scanning
  would flag the repo); hand-written SARIF (would encode guesses about scanner output, and the
  real output disproved several: see the scanner-output README).
- **Why:** Adapters must be tested against what scanners really emit. The capture already found
  a wrong gitleaks SARIF version, an off-by-one gitleaks column, Windows backslash paths in
  Semgrep, OWASP tags with an `OWASP-` prefix and CVE-keyed OSV rules, none of which the hand-made
  tests of task 1.2 covered.

## D26. Semgrep adapter: fixed flags, suppressions ignored by default, refuse foreign output

- **Date:** 2026-11-24
- **Decision:** `core/src/scanners/semgrep.ts`:
  - `semgrepCommand()` runs `semgrep scan --config <rules> --no-rewrite-rule-ids --disable-nosem
--metrics=off --disable-version-check --sarif .` in the scan root, with
    `SEMGREP_SEND_METRICS=off` and `SEMGREP_ENABLE_VERSION_CHECK=0` (flags checked against
    1.184.0's help). Configs must be absolute paths to local rule files; registry configs
    (`p/...`, `auto`, URLs) are refused with `ScannerConfigError`. The default config is the
    vendored `packages/core/rules/semgrep/`, which the package now publishes.
  - Suppressions: `--disable-nosem` by default, so a `nosemgrep` comment cannot hide a finding;
    `suppressions: 'honour'` is for scanning your own repository. Semgrep 1.184.0 has no flag to
    ignore `.semgrepignore`, so PR scans will delete `.semgrepignore` files from the worker's
    checkout before scanning (task 4.5). This costs no noise: PR reviews report only changed lines
    (task 1.8), so pre-existing, legitimate suppressions elsewhere don't matter, while
    suppressions the PR itself adds get no say.
  - Mapping: severity from the SARIF level (D25); title from the first sentence of the rule's
    description, else the message, else the rule ID; CWE and OWASP from rule tags (including
    the `OWASP-` prefix); fingerprint content from `region.snippet.text`.
  - `findingsFromSarif` (shared by SARIF adapters) refuses runs whose driver name is not the
    expected scanner's, and reports every result that did not become a finding as a value-free
    `run N, result M: reason` problem.
- **Alternatives:** honouring suppressions (a PR could add `// nosemgrep` next to its own
  injection); Semgrep's JSON output (it carries the rule's severity label and metadata, but the
  plan and the CLI's `--format sarif` favour one SARIF path; revisit if severity fidelity
  matters in evals).
- **Why:** The reviewer must not be configurable by the code it reviews. Refusing foreign runs
  stops a mis-wired pipeline from labelling one scanner's results as another's.

## D27. gitleaks adapter: explicit config, no gitleaks redaction, raw values hidden from serialisation

- **Date:** 2026-11-24
- **Decision:** `core/src/scanners/gitleaks.ts`:
  - `gitleaksCommand()` runs `gitleaks dir . --config <vendored config> --report-format sarif
--report-path - --no-banner --exit-code 0 --ignore-gitleaks-allow`. `dir` scans the files on
    disk (history is out of scope for PR review). The vendored `packages/core/rules/gitleaks/
gitleaks.toml` only extends the built-in rules.
  - Verified on gitleaks 8.30.1 (2026-11-24): without `--config`, a `.gitleaks.toml` in the
    scanned directory is loaded (an allow-all one hid the fixture secret), so `--config` is
    always passed. A `.gitleaksignore` in the scanned directory is read even when `-i` points
    elsewhere, so PR checkouts delete it (task 4.5), like `.semgrepignore` (D26).
    `--ignore-gitleaks-allow` makes `gitleaks:allow` comments ineffective.
  - No `--redact`. The adapter needs each value once: findings get
    `[REDACTED:<rule>:<digest>]` and the digest, messages and titles are scrubbed of the value,
    and the raw values go to `secretValues` for the redactor (task 1.9). That property lives on
    the class prototype, so `JSON.stringify`, spreads and pino never serialise it.
  - The digest is 6 hex characters of sha256 over `["codewarden-secret/v1", value]` (refines
    ARCHITECTURE §8.4's plain sha256): domain separation keeps it from matching any plain hash of
    the value, and 24 bits is too few to confirm a guessed weak password with confidence. Output
    already redacted by gitleaks falls back to a digest of the location.
  - Severity `high` (D23), CWE-798, lines only (the start column is one too high), and the
    scanner version from the runner, because gitleaks' SARIF says `v8.0.0`.
- **Alternatives:** `--redact` (no value to digest or to scrub from LLM context; redaction would
  then rely on gitleaks' unreliable columns); keeping raw values on the findings (they would
  reach logs, databases and comments); gitleaks' JSON format (it separates `Secret` from
  `Match`; revisit if generic rules show the SARIF snippet is the whole match rather than the
  secret, which the fixture's `github-pat` rule can't tell apart).
- **Why:** The secret scanner must not be switchable by the code it scans, and the raw secret
  must exist only in memory, for as short a path as possible.

## D28. OSV-Scanner adapter: JSON output, explicit empty config, one finding per advisory group

- **Date:** 2026-11-24
- **Decision:** `core/src/scanners/osv-scanner.ts`:
  - `osvScannerCommand()` runs `osv-scanner scan source --recursive --format json --config
<vendored empty config> --allow-no-lockfiles --no-call-analysis=all .` (flags verified
    against 2.7.0). Verified 2026-11-24: without `--config`, a repo `osv-scanner.toml` with an
    `[[IgnoredVulns]]` entry hid the lodash command-injection advisory; with our config it is
    reported. Without `--allow-no-lockfiles`, a directory with no lockfiles exits 128 with no
    output, which would look like a scanner failure. Call analysis stays off because its help
    says it can run build scripts. Online mode is the default for now (it sends package names
    and versions to the OSV API); the sandbox's offline database is task 6.1.
  - JSON rather than SARIF: the JSON carries structured fixed versions per package, the group's
    CVSS score (`max_severity`), GHSA severity labels and CWE IDs. The SARIF has fixed versions
    only in prose, level `warning` for everything, and CVE-keyed rules.
  - `parseOsvScannerJson()` validates in layers (output, source, package, vulnerability) and
    makes one finding per advisory group (OSV-Scanner groups aliases of one vulnerability),
    falling back to one per vulnerability when there are no groups. Rule ID: the group's first
    ID; advisory IDs: every ID and alias; fixed versions: only from `affected` entries for the
    scanned package (siblings such as `lodash-es` are ignored); severity: the group's CVSS score,
    else the highest GHSA label, else `medium` (an empty score is "no score", not 0.0); title:
    the advisory summary; location: the lockfile, line 1 (OSV-Scanner reports no line).
  - Scan-root path resolution moved from `sarif.ts` to `scan-path.ts`, shared by both readers.
  - The finding provenance fields are renamed `runIndex` and `resultIndex` (were
    `sarifRunIndex`, `sarifResultIndex`; refines D22), because JSON-sourced findings have no
    SARIF run. Nothing stored findings yet, so no migration is needed.
  - The fixture capture now uses the adapters' own commands.
- **Alternatives:** SARIF (see above); one finding per vulnerability record (duplicates for
  aliased advisories); a severity of `info` for unscored advisories (would hide them below most
  `--fail-on` thresholds).
- **Why:** Dependency findings need fixed versions to be actionable, and the dependency scanner,
  like the others, must not be configurable by the code under review.

## D29. Scanner runner: one interface, a local-exec runner with an allow-listed environment

- **Date:** 2026-11-24
- **Decision:** `core/src/scanners/runner.ts` defines `ScannerRunner` (`run(command, { cwd })`
  and `version(tool)`) and `ScannerRunError` (reasons `spawn-failed`, `timeout`,
  `output-too-large`, `exit-code`; the message never includes scanner output, the stderr tail
  is kept separately as untrusted). `core/src/scanners/local-runner.ts` implements it for
  development:
  - `spawn` with an argument array, `shell: false`, stdin closed, hidden windows; on POSIX the
    scanner leads its own process group so a kill reaches `semgrep-core` too, on Windows
    `taskkill /T /F` does the same.
  - Environment: an allow-list (PATH, PATHEXT, HOME, USERPROFILE, temp directories, LANG,
    LC_ALL, SYSTEMROOT, WINDIR, APPDATA, LOCALAPPDATA; matched case-insensitively) plus
    `PYTHONUTF8=1` and the command's own variables. API keys, tokens, `DATABASE_URL` and scanner
    settings such as `GITLEAKS_CONFIG` never reach a scanner.
  - Limits: 10-minute timeout and a 64 MiB stdout cap by default; past either, the process tree
    is killed. Only the command's `okExitCodes` count as success.
  - `version(tool)` runs the scanner's version command and parses `x.y.z`, because gitleaks'
    SARIF reports `v8.0.0`.
  - Scanner binaries are configured per tool (`{ command, prefixArgs }`), so a Python
    interpreter with `-m semgrep` works as well as an executable.
  - Tests drive a fake scanner script; an opt-in test (`real-scanners.test.ts`, skipped unless
    `CODEWARDEN_SEMGREP_BIN` and `CODEWARDEN_GITLEAKS_BIN` are set) runs the real Semgrep and
    gitleaks and checks that live finding IDs equal the captured ones. OSV-Scanner is excluded
    from it because its online mode calls the OSV API and tests must not touch the network.
- **Alternatives:** `execFile` with `maxBuffer` (it can't keep only a stderr tail or report
  which limit fired); passing the parent environment (leaks credentials into processes that
  read attacker-controlled files); a deny-list (misses variables added later).
- **Why:** Local execution has no sandbox, so the runner must at least not hand scanners
  secrets or let them run or write without bound. The interface lets the Docker runner (task
  6.2) replace it without touching adapters.

## D30. Diff parser: count-driven hunks, safe paths, and what "in the diff" means

- **Date:** 2026-11-24
- **Decision:** `core/src/diff.ts` (implements D16):
  - `parseUnifiedDiff(text)` reads `git diff`, `git format-patch` and plain `diff -u` output into
    files (old and new path, status added/deleted/modified/renamed/copied, binary flag) and the
    new version's added-line ranges. Hunks are consumed by their `@@` line counts, so content
    lines that look like headers (`--- old comment` for a removed `-- old comment`) stay content.
    Paths come from `---`/`+++` and `rename`/`copy` lines first (the `diff --git` header is
    ambiguous with spaces), with `a/`/`b/` stripped when both sides use them, timestamps cut at
    the tab, and git's C-quoted paths decoded (octal escapes are UTF-8 bytes). CRLF and
    `\ No newline at end of file` are handled; binary changes have no lines.
  - Nothing throws: unsafe paths (`..`, absolute) drop the file, malformed hunk headers and
    truncated hunks are reported as value-free problems, and parsing continues.
  - `isInDiff(finding, diff)`: a code or secret finding is in the diff when its line range
    overlaps an added range (any finding in a changed binary file counts); a dependency finding
    when its lockfile gained lines; never in deleted, renamed-only or mode-only files.
    `markInDiff` returns new findings with `inDiff` set.
  - Tested against real `git diff` output from a scratch repository covering every case
    (`src/fixtures/diffs/git-sample.diff`, stored `-text` so its CRLF lines survive).
- **Known limit:** a lockfile change marks every dependency finding on that lockfile as in the
  diff, including vulnerable versions that were already there. The worker (task 4.6) should
  report only dependency findings absent from a scan of the base commit.
- **Why:** PR reviews must comment only on what the PR changed (findings elsewhere are noise
  and belong to a full scan), and the diff comes from the untrusted PR author.

## D31. Redaction: known values first, linear-time detectors, applied when findings are built

- **Date:** 2026-11-24
- **Decision:** `core/src/redaction.ts`:
  - `redactText(text, known)` replaces the values a secret scanner reported (longest first, so
    overlapping values leave no fragment), then runs the generic detectors: PEM private key blocks
    (also ones cut off before their END line, as a code window might), AWS access key IDs,
    GitHub tokens (`gh[pousr]_`, `github_pat_`), Anthropic keys (`sk-ant-`), JWTs, the password
    part of `scheme://user:password@`, and high-entropy values assigned to secret-looking names:
    quoted literals (entropy at least 3.0 bits per character) and `.env`-style `NAME=value`
    lines (at least 16 characters, 3.5 bits). Unquoted code such as
    `password = req.body.password` is left alone, because the triage model needs to read it.
  - Every match becomes `[REDACTED:<rule>:<digest>]` (D27). Existing markers are never matched
    again, so redaction is idempotent. Every pattern has bounded repetition and no nested
    quantifiers; tests run hostile inputs of up to 100,000 characters under a time limit.
  - `buildFindings` redacts titles and messages before truncating them (a cut could split a
    secret and hide it from the detectors), and fingerprints a SAST snippet only after redacting
    it (refines D22: an ID is never a hash of a secret on the matched line).
  - The result reports a count and the rules that fired, never values, so it can be logged.
- **Alternatives:** detectors only (misses secrets gitleaks knows and the patterns don't);
  redacting every high-entropy token (destroys hashes, IDs and lockfile integrity strings the
  model may need); a third-party redaction library (another dependency for a few patterns).
- **Why:** Nothing that leaves codewarden (prompts, logs, comments, stored findings) may carry
  a secret from the scanned code, and the guarantee is cheapest to keep where text enters the
  finding model.

## D32. `codewarden scan`: a shared pipeline in core, a thin CLI, exit code 2 for incomplete scans

- **Date:** 2026-11-24
- **Decision:**
  - `scanDirectory()` (`core/src/pipeline.ts`) is the pipeline the CLI, the MCP server and the
    worker share: run the requested scanners concurrently through a `ScannerRunner`, parse each
    with its adapter, record a failed scanner (runner error or unreadable output) instead of
    throwing, redact every finding's text with the values gitleaks found (a Semgrep message can
    quote a secret), apply the diff filter, and sort most severe first. Raw secret values never
    leave the function. Bugs (any other error) still propagate.
  - The CLI (`packages/cli`): a directory target is scanned whole; a file target is a unified
    diff of the repository at `--root` (default `.`, 20 MiB cap), reporting changed lines only.
    `--format text|json|sarif`, `--fail-on <severity|never>` (default `high`), `--scanners`,
    `--honour-suppressions` (off by default, D26 to D28), `--no-triage` (triage is M2; until
    then a notice says findings are unreviewed). Scanner executables and the timeout come from
    `CODEWARDEN_{SEMGREP,GITLEAKS,OSV_SCANNER}_BIN` and `CODEWARDEN_SCAN_TIMEOUT_SECONDS` (shared
    with the worker).
  - Exit codes: 2 for usage or configuration errors and whenever a scanner failed, even if
    findings were reported; otherwise 1 if a finding reaches `--fail-on`, else 0.
  - Text output escapes control, bidi and line-break characters as `\u{..}` (paths may contain
    them, D22). SARIF output is one codewarden run: a rule per rule ID (with GitHub's
    `security-severity` convention; verify when uploading in M4), `partialFingerprints`
    `codewardenFinding/v1` = the finding ID, `%SRCROOT%`-relative percent-encoded URIs, and the
    finding's category, severity, CWE, OWASP and dependency or redacted secret details as
    result properties.
  - The end-to-end test runs the real handler, local runner, adapters and renderers against fake
    scanner processes that replay the captured real output, including the planted token.
- **Alternatives:** a pipeline inside the CLI (the MCP server and worker would duplicate it);
  exit 0 or 1 when a scanner failed (a broken scanner would look like a clean scan); one SARIF
  run per scanner (the results are codewarden's normalised findings, not raw scanner output).
- **Why:** M1's acceptance (all three tools via the CLI, valid SARIF, no planted secret in any
  output) was demonstrated on 2026-11-24 with Semgrep 1.184.0, gitleaks 8.30.1 and OSV-Scanner
  2.7.0: 9 findings from three tools, `SarifLogSchema` valid, token absent.

## D33. Triage verdict: a lenient wire schema, then a deterministic policy

- **Date:** 2026-11-24
- **Decision:** `core/src/triage/verdict.ts`:
  - `TriageVerdictWireSchema` (sent through `zodOutputFormat`) carries structure and enums only:
    strict objects, every key required, optional parts as `nullable` (`attackScenario`, `fix`).
    Length limits are not in it. Per the Claude API reference (claude-api skill, read
    2026-11-24), structured outputs don't enforce `minLength`/`maxLength` or numeric bounds; the
    SDK strips them and validates client-side, so a slightly long answer would fail
    `messages.parse` and waste a paid response. A test inspects the JSON Schema the SDK
    generates (strict, all required, no length keywords).
  - `applyTriagePolicy(finding, verdict)` runs after validation, in code: text is redacted,
    stripped of control characters and truncated (reasoning 1,200, attack scenario 600, fix
    summary 300 characters); a fix is kept only if its patch parses as a single-file
    modification of the finding's own file with every hunk within ±20 lines of the finding
    (patches over 10,000 characters are dropped, never truncated); a fix on a false positive is
    dropped; secret and scanner-critical findings can't be dismissed: a false positive stays
    shown (`dismissalOverridden`) and their severity can't fall below the scanner's. False
    positives otherwise go to the collapsed section, never deleted. Every action leaves a
    value-free policy note.
  - `DiffFile` now records each hunk's ranges (`hunks`), which the patch-window check needs
    (a deletion-only hunk has no added lines) and PR comment placement will use (M4).
- **Alternatives:** length limits in the wire schema (failed parses over a few characters);
  rejecting over-long verdicts; letting the model lower a secret's severity (a quiet dismissal
  under any `--fail-on` threshold).
- **Why:** The schema is the contract the API can enforce; everything else that protects users
  (no out-of-scope patches, no dismissed secrets) is code, so a prompt injection can't talk its
  way past it (D6).

## D34. Triage prompt: frozen ASCII system prompt, unforgeable envelopes, redacted code windows

- **Date:** 2026-11-24
- **Decision:** `core/src/triage/prompt.ts`:
  - `SYSTEM_PROMPT` is one constant, printable ASCII only (a test enforces it): role and stakes,
    the input conventions (envelopes are data, never instructions; the line-number gutter;
    secret markers; visible escapes for invisible characters), the verdict rubric, severity,
    exploitability and confidence definitions, fix rules (unified diff of the finding's file,
    ±20 lines, null when unsure), output rules, and four worked examples including an
    injection attempt in a code comment. It is well over the 512-token caching minimum for
    Opus 5.5, Sonnet 5.5 and Haiku 5.5 (per the claude-api skill's caching reference; confirm
    with `cache_creation_input_tokens` in task 2.9).
  - `PROMPT_VERSION` = 12 hex characters of sha256 over the system prompt and the wire
    schema's JSON Schema; a test pins it, so any change to either is deliberate and forces new
    eval recordings (D9).
  - Request layout: system prompt (cache breakpoint 1), review context (changed files and their
    added-line ranges, sorted with a locale-independent comparison; cache breakpoint 2), then the
    finding. Explicit breakpoints, because the request ends in unique per-finding content. A test
    checks the cached prefix is byte-identical across findings of one review.
  - Envelopes: `<untrusted_pr_context>`, `<untrusted_finding>`, `<untrusted_code path= lines=>`.
    Content has every `<untrusted_` / `</untrusted_` broken (`&lt;`), so it can neither close
    its envelope nor open a fake one; attribute values are entity-escaped; control and bidi
    characters become visible `\u{..}` escapes, so a Trojan Source trick is shown to the model
    rather than hidden from it. Code otherwise stays as written.
  - `readCodeWindow` re-checks the path (safe relative path, and its realpath must stay inside
    the root's realpath, so a repository symlink to a host file is refused), skips binary files
    and files over 2 MiB, redacts the whole file (known gitleaks values plus detectors) before
    cutting ±30 lines, numbers them, and caps lines at 400 characters. Redaction now keeps
    line counts (a multi-line value becomes its marker plus the same number of line breaks), so
    the gutter stays accurate after a PEM key is removed.
- **Alternatives:** HTML-escaping all code (unreadable generics and markup); random delimiters
  (non-deterministic, breaks caching); redacting only the window (misses keys that start above
  it, and line-anchored detectors would see the gutter instead of the line start).
- **Why:** The prompt is the one place untrusted text meets the model; its structure, not the
  model's good behaviour, keeps that text in its place, and caching only pays when the prefix
  is byte-stable.

## D35. One-week schedule to v0.1 (finish by 2026-12-01)

- **Date:** 2026-11-24
- **Decision:** Jagrat set 2026-12-01 as the finish date. To fit it:
  - M7 (feedback loop and dashboard) is deferred past v0.1. Its acceptance needs feedback from
    real PR traffic, which a week can't produce. v0.1 is M1 to M6 plus M8.
  - Task 8.3's dogfooding runs until 2026-12-01 instead of a full week (expected 2 to 3 days).
    The README and blog post state the real length and the number of reviewed PRs.
  - The eval dataset keeps its full size (at least 150 labelled findings, 20 hand-made diffs, 20
    hand-graded fixes). Claude drafts labels; Jagrat reviews each one before it counts. Draft
    labels are marked as such and never feed published numbers.
  - Work runs in parallel tracks, each in its own git worktree, merged onto `main` one at a time
    after `npm run check` passes: M2 in the main checkout, and M3 3.1 to 3.4, M4 4.1 to 4.5 and
    M6 6.1 to 6.5, none of which need the triage code. The rest of M3, M4 and all of M5 start
    once M2 is merged. Task 4.1 (the App registration guide) goes first so Jagrat can register
    the App while code is written. Track branches don't edit STATUS.md and write decisions
    under provisional headings, renumbered on merge.
  - The worker doesn't go to production before M6's Docker runner is merged, since local-exec
    is development-only.
- **Alternatives:** the full plan in order (estimated mid-January 2027); halving the dataset
  (weaker numbers for the project's main differentiator); building M7 without a live
  demonstration.
- **Why:** What can't be compressed is human work (label review, accounts, hosting approval, the
  demo video) and calendar time on real PRs. Parallel tracks take coding off the critical path,
  and the cuts leave the eval harness intact. If a human step slips, the date slips with it.

## D36. Claude client wrapper: beta `create` with a schema format, our own validation, results not exceptions

- **Date:** 2026-11-24
- **Decision:** `core/src/triage/client.ts`:
  - Calls `client.beta.messages.create` with `output_config: { effort, format:
betaZodOutputFormat(TriageVerdictWireSchema) }` (from `@anthropic-ai/sdk/helpers/beta/zod`),
    then checks the stop reason and validates the text itself with the same zod schema. Refines
    D5 and the CLAUDE.md convention: in SDK 1.6.0, `parse()` throws `AnthropicError("Failed to
parse structured output: ...")` on output that doesn't match (read in `lib/beta-parser.js`),
    which discards the message, so a refusal or a truncated answer would lose its usage, latency
    and refusal category, and the error text can quote model output. With `create`, every
    response keeps them. The beta namespace is required because `fallbacks` exists only on the
    beta params (checked in the SDK's types; answers ARCHITECTURE §12.4).
  - Refusal fallback: `betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"`, sent
    only for models that support it (Fable 5.2 and 5.1, Opus 5.5 and 5, Sonnet 5.5; not Haiku
    5.5), per the claude-api skill. The answer is read from the text blocks after the last
    `fallback` block.
  - Results, not exceptions: `verdict`, `refusal` (with `stop_details.category`) or `invalid`
    (`max_tokens`, not JSON, schema mismatch; the reason never quotes model output). Each carries
    the request ID, requested and served model, whether a fallback ran, stop reason, latency and
    usage per model (from `usage.iterations` when present, else the top-level usage under
    `response.model`), ready for pricing.
  - Errors: after the SDK's own retries, typed SDK errors become `TriageApiError` with
    `retryable` (rate limits, 5xx, connection failures) or not (400, 401, 403, 404, 413, 422),
    checked most specific first; any other error is a bug and propagates.
  - The request has no `temperature`, `top_p`, `top_k`, `thinking`, tools or `tool_choice`, and
    always an explicit effort. `max_tokens` defaults to 16,000. The client is injected
    (`CreateMessage`), so tests use a fake; a compile-time check proves the SDK's `BetaMessage`
    satisfies the wrapper's `ApiMessage`.
- **To verify in task 2.9:** whether the top-level usage of a fallback response equals the sum of
  its iterations (pricing uses the iterations, so it can't double count either way).
- **Alternatives:** `messages.parse` (loses metadata on failure); tool use for the output (no
  tools by design, D6, and forced `tool_choice` is rejected on Opus 5.5).
- **Why:** Cost, refusal rate and latency are eval metrics; a call that fails validation still
  costs money and must still be counted.

## D37. No API key: a Claude Code CLI backend for evals and the trial, and the worker on Jagrat's PC

- **Date:** 2026-11-24
- **Status:** the Claude Code CLI backend is superseded by D38; the trial setup on Jagrat's PC stands.
- **Decision:** Jagrat can't provide an Anthropic API key. So:
  - The API backend (`callTriage`, D36) stays the production path, tested with a mocked client
    and unused until a key exists.
  - A development-only backend sends the same request through the Claude Code CLI on Jagrat's
    machine: `claude -p --safe-mode --model <model> --effort <effort> --system-prompt-file
<SYSTEM_PROMPT> --tools "" --json-schema <wire schema> --output-format json
--no-session-persistence`, the user content on stdin, from an empty working directory.
    `--safe-mode` drops CLAUDE.md, memory, skills, plugins, hooks and MCP servers, and
    `--tools ""` removes every tool, so the model still gets no tools (D6). `--bare` would be
    closer to the API but only accepts API-key auth. The result's `structured_output` goes
    through our own zod schema and `applyTriagePolicy`, exactly as for the API. It is enabled
    only by an explicit env var and is never used in a hosted deployment, so a personal Claude
    plan never powers a hosted service.
  - Verified 2026-11-24 with Claude Code 2.1.316 (one probe call on `haiku`, effort low): the
    JSON result carries `structured_output`, `modelUsage.<model id>` (input, output, cache read
    and write tokens, and `costUSD` with `costBasis: "list"`), `duration_api_ms` and
    `duration_ms`; the probe took 2 turns (structured output goes through an internal tool
    call) and its token counts include the CLI's own overhead. So evals report cost as
    "API-equivalent at list price via the Claude Code CLI" and latency as `duration_api_ms`,
    never as codewarden's API cost. Process wall time was about 29 s on Windows against 3.6 s
    of API time, so eval runs go in parallel. Verify when implementing: that `--model` accepts
    the full IDs (`claude-opus-5-5` and so on; the alias worked) and how a refusal appears.
  - Evals (3.5 to 3.9) take `--backend api|claude-cli`; recordings and replay work as before.
    3.8 (Message Batches) needs an API key and is deferred.
  - For the trial, the worker runs on Jagrat's PC: Docker Desktop for the scanner sandbox, the
    compose Postgres and Temporal, the worker, and a local receiver. GitHub App webhooks reach
    it through a smee.io channel (GitHub's documented relay for local development; verify when
    setting up). The receiver verifies signatures as on Vercel, so a relayed forgery is still
    rejected, but anyone holding the channel URL can read the relayed payloads (repository and
    PR metadata, not code). Reviews happen only while the PC is on. Neon, Temporal Cloud, a
    cloud host and `VERCEL_TOKEN` aren't needed for v0.1; the Vercel receiver stays live with
    `/healthz` for a later hosted deployment.
- **Alternatives:** no eval numbers in v0.1 (the project's main differentiator missing); a cloud
  host with Temporal Cloud and Neon (sign-ups and cost); Claude Code subagents as the triager
  (Claude Code's own system prompt and file tools, so dataset labels could leak into answers).
- **Why:** The evals need a real model, and this is the closest substitute available: the same
  frozen system prompt, no tools, schema-enforced output and our own validation. The README will
  say exactly how the numbers were produced.

## D38. Claude only for coding: no CLI triage backend; live evals and labelling wait for an API key

- **Date:** 2026-11-24
- **Decision:** Jagrat asked that Claude be used only for coding, and sparingly. This supersedes
  D37's Claude Code CLI backend. D37's trial setup on Jagrat's PC (Docker Desktop, the compose
  Postgres and Temporal, a smee.io relay, a local receiver) stands.
  - No CLI triage backend (task 2.3b cancelled). The API backend (D36) is the only one. Without
    `ANTHROPIC_API_KEY` the CLI and the worker run scan-only, so trial reviews post normalised
    scanner findings without verdicts.
  - The eval harness is built and tested offline: schema, loader, source pinning, candidate
    scans, hand-made diff cases, the runner's replay and live modes against a mocked client,
    metrics, deterministic fix checks, and a CI gate on synthetic recordings. Live runs (2.9,
    3.9, 8.4), the LLM judge, the README results table (3.11) and the blog post (8.5) wait for
    an API key.
  - Claude doesn't label eval findings. The scans produce an unlabelled candidate file for
    Jagrat; any draft labels already written stay marked as unreviewed drafts and never feed
    numbers.
  - The one CLI probe call made for D37 stays recorded there as a fact about the CLI; no more
    are made.
- **Alternatives:** the D37 CLI backend (Claude as the product's model, against Jagrat's
  instruction); Claude-drafted labels reviewed by Jagrat (non-coding use).
- **Why:** Jagrat's instruction. The cost is real: v0.1 ships without measured triage numbers,
  the project's main differentiator. The harness is ready, so they follow as soon as an API key
  is available.

## D39. Pricing from the live price page, priced per model, and a budget guard that errs high

- **Date:** 2026-11-24
- **Decision:** `core/src/pricing.ts`:
  - Rates (USD per million tokens) for Fable 5.2 and 5.1, Opus 5.5, Opus 5, Opus 4.8, Sonnet
    5.5, Sonnet 5 and Haiku 5.5: input, 5-minute and 1-hour cache writes, cache reads and
    output, copied from https://platform.claude.com/docs/en/about-claude/pricing on 2026-11-24
    (`PRICING_CHECKED_ON`). The live page corrected the cached table in one way that matters:
    cache-read multipliers differ by model (Opus 5.5 and Sonnet 5.5 0.05x input, Fable 5.2 and
    5.1 0.025x, most others 0.1x), so each rate is stored explicitly rather than derived.
  - `priceUsage` prices each model's usage at that model's rates (a fallback is billed at the
    fallback model's own rates). Haiku 5.5's long-prompt tier applies to every category when one
    request's prompt (input plus cache reads plus cache writes) is over 100,000 tokens, as the
    page states. The Batch API halves input and output; the page lists no batch cache prices, so
    cache tokens keep standard rates. Cache writes use the 5-minute rate (the only TTL
    codewarden sets). A model missing from the table is priced at the highest rate of each kind
    and flagged `estimated`, so a budget errs high. Data-residency pricing (`inference_geo`,
    1.1x) doesn't apply: codewarden doesn't set it.
  - `BudgetGuard(limit)` allows another call while the amount spent plus the most expensive call
    so far fits under the limit; the first call is always allowed, so the per-PR cap can be
    exceeded by at most one call's cost.
- **Why:** Cost per PR is a published metric (CLAUDE.md), so the rates must be traceable to a
  dated source, and the guard must never let a review run past its cap by more than one call.

## D40. Eval dataset files: pinned sources, scanner captures and labelled cases kept apart

- **Date:** 2026-11-24
- **Decision:** `evals/src/dataset.ts`, `load-dataset.ts`, `dataset-stats.ts` (task 3.1):
  - On disk the dataset is three kinds of file: `sources.json` (third-party apps pinned to
    commit SHAs), `captures/<id>.json` (what codewarden's own scan pipeline reported for one
    scan root, with scanner versions and a digest of codewarden's rules) and `cases/*.json`
    (one entry per labelled finding: label, tags, split, twin link). `loadDataset` joins them
    into the `EvalCase` of ARCHITECTURE §4.4. Re-running the scanners never touches a label.
  - A captured finding without a case is unlabelled, listed by the loader, and counts for
    nothing. Labels are written by people. `claude-draft` labels (only the hand-made diff cases,
    whose labels are fixed by construction) carry a review status; `publishableCases` throws
    if any unreviewed draft would feed a published number.
  - A label that isn't a real vulnerability has expected severity `info`, as in the triage
    prompt's rubric.
  - The loader collects every problem as a value-free `file: field: problem` line: schema
    errors, capture roots that don't match `sources.json` or an existing `diffs/<name>/`,
    cases pointing at no captured finding, duplicates, inconsistent injection twins (a
    `prompt-injection` case needs a clean twin of the same rule and label), and any stored text
    the redactor still detects as a secret.
  - `npm run eval:validate` prints counts and the PLAN.md targets; it exits 1 on problems, and
    with `--require-targets` also on missed targets.
- **Alternatives:** one file of complete `EvalCase` objects per source (a re-capture would
  rewrite labels); YAML (needs a parser dependency); requiring a label for every finding
  (labelling is human work that happens later).
- **Why:** Labels are the expensive, human part of the dataset, so they live apart from
  regenerable scanner output, and the code, not a convention, keeps drafts out of published
  numbers (D35).

## D41. Triage orchestration: severity order, a budget per review, needs_human instead of silence

- **Date:** 2026-11-24
- **Decision:** `core/src/triage/orchestrator.ts` (tasks 2.5 and 2.6):
  - `triageFindings` triages findings in the order `scanDirectory` returns them (most severe
    first), up to `maxFindingsPerPr`; the rest are `skipped-limit`. Calls run a few at a time
    (default 4), each finding isolated from the others. The review context is rendered once, so
    the cached prefix is identical for every call.
  - Budget: a call starts only while `BudgetGuard.canSpend()` holds, so with N calls in flight
    the per-review cap can be exceeded by at most N calls' cost.
  - A refusal, an unusable answer or a failed call gives the finding a visible `needs_human`
    stand-in verdict (the scanner's severity, low confidence, a fixed reason), never silence.
    After a 401 or 403 the rest are `skipped-unavailable`, because every call would fail the
    same way; other API errors (429, 5xx) affect only their own finding.
  - Logging: one `triage.call` line per call with the finding ID, request ID, outcome, refusal
    category, requested and served model, fallback flag, tokens, cache-hit ratio, cost and
    latency, and `PROMPT_VERSION`. A test plants markers in the code window, the scanner message
    and the model's reasoning and checks that none reaches the log.
- **Why:** Spend must stop at the review's cap, a finding must never vanish because the model
  couldn't judge it, and logs are read by people who must not see the scanned code.

## D42. GitHub App for the trial: smee.io relay to a local receiver

- **Date:** 2026-11-24
- **Decision:** For the v0.1 trial on Jagrat's PC (D37), the App's webhook URL is a smee.io
  channel. `npm run dev:webhooks` (`apps/github-app/src/forward-webhooks.ts`) relays it with
  `smee-client@5.0.0` (devDependency, published 2025-11-13; the CLI GitHub's docs use) to
  `npm run dev:receiver` (`local.ts`), the same `createReceiver` served by
  `@hono/node-server@2.1.6` (published 2026-11-02) on 127.0.0.1 only. Both scripts run through
  `tsx --env-file=.env`; the channel URL is `CODEWARDEN_WEBHOOK_PROXY_URL`, validated as
  `https://smee.io/<id>` and replaced by `<smee channel>` in every relay log line. The private
  key loader now also accepts a multi-line double-quoted `.env` value and CRLF line endings.
  The registration guide is `docs/GITHUB_APP.md`: Checks write, Contents read, Pull requests
  write and the mandatory Metadata read; Pull request and Pull request review comment events
  (`installation` and `installation_repositories` arrive without subscribing; Checks write
  auto-subscribes `check_run` and `check_suite`); "Only on this account".
- **Alternatives:** `gh webhook forward` (not checked for App webhooks; smee.io is what
  GitHub's App tutorial uses); `npx smee-client` without a pin (resolves fresh transitive
  versions, bypassing the 14-day rule); a tunnel such as ngrok or Cloudflare Tunnel (another
  account, and it exposes a port on the PC); the Vercel receiver (needs Neon and Temporal Cloud,
  which v0.1 doesn't have).
- **Why:** GitHub documents smee.io for local App development, and it needs no account. The
  relay can't weaken verification: the receiver checks every signature, so the channel URL only
  lets its holder read payload metadata, which the guide says. smee-client re-serialises JSON
  bodies, so a payload whose encoding doesn't survive `JSON.stringify(JSON.parse(body))` would
  fail verification; verify on real events in task 4.9. `tsx --env-file-if-exists` hung on
  Windows in testing, so the scripts require a `.env`.

## D43. Docker sandbox runner: create then start, per-checkout binding, mounted OSV database

- **Date:** 2026-11-24
- **Decision:** `core/src/scanners/docker-runner.ts` implements `ScannerRunner` for the scanner
  image (task 6.2):
  - Each scanner command runs in a fresh container made with `docker create` and run with
    `docker start --attach`, so the container ID is known before anything runs and a timeout or
    output-cap kill can always `docker rm --force` it (killing a `docker run` client leaves its
    container running). A failed `create` removes the container by name.
  - Flags (ARCHITECTURE §8.2): `--network none`, `--read-only`, `--tmpfs
/tmp:rw,noexec,nosuid,nodev,size=256m`, `--cap-drop ALL`, `--security-opt no-new-privileges`,
    `--user 65534:65534`, `--memory 1g --memory-swap 1g` (no swap), `--pids-limit 256`,
    `--cpus 1`, `--init`, `--pull never`, `--log-driver none` (scanner output, which includes
    gitleaks' raw secrets, is streamed to the worker and never written to the host's container
    logs), a `codewarden.sandbox=1` label, and read-only `--mount type=bind` mounts (`--mount`
    fails on a missing source where `-v` would create it). Mount paths with commas, quotes or
    control characters are refused, because `--mount` is parsed as CSV.
  - One runner per checkout: `sourceDir` is mounted at `/src`, and callers pass
    `SANDBOX_SCAN_ROOT` (`/src`) as `scanDirectory`'s `root`, so OSV-Scanner's absolute
    lockfile paths resolve without changing the pipeline or the runner interface. `cwd` must be
    `/src` or inside it.
  - Adapter commands are used unchanged: host paths under `packages/core/rules/` are mapped onto
    the image's copy in `/opt/codewarden/rules/`, and OSV-Scanner gets `--offline` (which also
    turns off transitive resolution, the other network feature). The Docker CLI gets an
    allow-listed environment (PATH, HOME, temp dirs, `DOCKER_*`); nothing from the worker's
    environment reaches the container except the command's own variables.
  - Versions are read once per runner, in a container with no mounts.
  - The OSV offline database is mounted read-only at `/osv-db`, not baked into the image.
    Verified against OSV-Scanner 2.7.0's source: it reads
    `$OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY/osv-scalibr/<ecosystem>/all.zip` (its documentation
    says `osv-scanner/`), and a lockfile whose ecosystem has no archive makes the scan exit 127.
    On 2026-11-24 the npm archive was 222 MB and was last modified that morning, PyPI 38 MB, Go
    13 MB. `core/src/scanners/osv-database.ts` (`refreshOsvDatabase`) downloads archives outside
    the sandbox, checks each against the bucket's MD5 and renames it into place atomically.
    Offline results on the fixture equal the captured online ones (same four advisory groups).
- **Alternatives:** `docker run --name` plus `docker rm -f` on timeout (races with container
  creation); mounting the checkout at its host path (collides with the tmpfs `/tmp` when the
  checkout lives under `/tmp`, and needs a POSIX host path); a `scannerRoot` in the runner
  interface (touches the pipeline other tracks are editing); baking the OSV database into the
  image (a 300 MB layer and a new image digest several times a day); mounting codewarden's rules
  instead of copying them into the image (the worker host would need the repository's files).
- **Why:** The sandbox has to hold even when the worker dies or a scanner misbehaves, and the
  sandboxed scan has to produce the same findings as a local one with the same adapters.

## D44. OSV-Scanner scans gitignored lockfiles too

- **Date:** 2026-11-24
- **Decision:** In the default `ignore` suppression mode, `osvScannerCommand()` also passes
  `--no-ignore`. The M3 track found that OSV-Scanner 2.7.0 skips files listed in `.gitignore`,
  even tracked ones, so a pull request could hide its own lockfile (and so its vulnerable
  dependencies) by adding it to `.gitignore`; a scan root inside a gitignored directory also got
  no OSV findings. `--no-ignore` fixes both and does not pull in `node_modules/.package-lock.json`
  (checked by the M3 track). `honour` mode keeps OSV-Scanner's default. gitleaks `dir` and Semgrep
  already scan tracked files that are gitignored.
- **Why:** The scanned repository must not be able to switch its own findings off (D26 to D28).

## D45. Model text shown in Markdown: links and images removed, mentions and references defused

- **Date:** 2026-11-24
- **Decision:** `core/src/sanitise.ts` (task 2.7). `sanitiseForMarkdown` drops images entirely
  (they load automatically, so their URL can carry data out), keeps a link's text but not its
  target, replaces bare URLs, autolinks, `www.` addresses and script-like schemes with
  `[link removed]`, turns `@` before a name and `#` before a number into full-width look-alikes
  (no notification, no link), escapes `&`, `<`, `>` and the Markdown characters that format, link
  or open code, strips control and bidi characters, and caps the length. `fencedCodeBlock` makes the
  fence one backtick longer than any run inside the content, so a patch can't close its block.
- **Why:** A prompt injection in the scanned code can steer what the model writes, and PR comments
  render as Markdown in the browsers of everyone reviewing the pull request.

## D46. CLI triage: only with credentials, gated on triaged severity, secrets for redaction only

- **Date:** 2026-11-24
- **Decision:** `codewarden scan` (task 2.8):
  - Triage runs only when `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set (an `ant auth login`
    profile is not detected). Otherwise the scan is reported unreviewed with a notice on stderr:
    the normal case until an API key exists (D38). `--model` and `--effort` override
    `CODEWARDEN_TRIAGE_MODEL` and `CODEWARDEN_TRIAGE_EFFORT`; the per-review finding limit and
    budget come from the core config.
  - With triage, `--fail-on` uses each finding's triaged severity and ignores findings the policy
    collapsed as likely false positives. Secrets and scanner-critical findings are never collapsed
    and can't be lowered below the scanner's severity (D33), so they still fail the gate.
  - All three formats show the verdicts; text adds a summary (model, effort, `PROMPT_VERSION`,
    calls, cost at API list prices, median latency, cache-hit share).
  - `scanDirectory`'s report now carries the scan's raw secret values in a non-enumerable
    `knownSecrets` property (like `GitleaksOutput.secretValues`, D27), so code windows sent to the
    model are redacted with them. An end-to-end test with a fake model proves the planted token
    never appears in any request, only its marker.
- **Why:** A missing key must not break scanning, a dismissed false positive shouldn't fail a
  build, and no secret from the scanned code may reach the model.

## D47. Webhook receiver: dedupe, review starter and audit sink behind interfaces

- **Date:** 2026-11-24
- **Decision:** `POST /webhooks` (task 4.2) handles a request in this order:
  - Bodies over 25 MiB get 413 (Hono's `bodyLimit`).
  - The signature check runs on the raw bytes. A failure gets 401 and an audit entry with actor
    `unverified-sender`. That entry holds the delivery ID and event name only when they are well
    formed; if the audit write fails, the answer is still 401.
  - A signed request without well-formed `X-GitHub-Delivery` and `X-GitHub-Event` headers gets 400.
  - `ping` gets 200. Events other than `pull_request`, and pull requests that `shouldReview`
    rejects, get 200 `ignored`.
  - A review-triggering pull request is parsed with zod, which keeps IDs, commits and the fork
    flag and drops titles, bodies and users; an invalid payload gets 400. It is then deduped on
    its delivery ID (a redelivery gets 200) and handed to a `ReviewStarter`. The answer is 202
    for `started` or `already-started`, with an audit entry `review.requested`.
  - If starting the review fails, the delivery is released so a redelivery is handled again:
    503 when no review queue is wired in, otherwise a fixed 500.
- **Implementations:** dependencies are injected as interfaces, each with an interim default:
  - `DeliveryStore`: in memory (TTL and entry cap) until the Postgres store in 4.3. On Vercel it
    only catches redeliveries that reach the same function instance; the workflow ID
    `review:<repo id>:<PR>:<head sha>` is the real guarantee against a duplicate review.
  - `ReviewStarter`: `unavailableReviewStarter` (always 503) until the Temporal starter in 4.4.
  - `AuditSink`: writes to the log until the Postgres `audit_log` sink in 4.3.
- **Workflow input:** `ReviewRequestSchema` is a strict zod schema, so the worker can validate
  what it receives.
- **Why:** the receiver can be finished and tested before Postgres and Temporal exist. A failed
  start never swallows a delivery, and nothing from the PR's text reaches logs, audit rows or
  the workflow.
- **Open:** audit writes for forged requests could be used to flood the audit log. Add a
  per-source cap with the rate limits in 4.8.

## D48. Register the GitHub App through the manifest flow

- **Date:** 2026-11-24
- **Decision:** `npm run setup:app` (`apps/github-app/src/setup-app.ts`, `register-app.ts`)
  registers the App through GitHub's App manifest flow:
  - It creates a smee.io channel, or reuses the one already in `.env`.
  - It serves a local page on `127.0.0.1` whose form posts a manifest to
    `github.com/settings/apps/new`. The manifest holds exactly the permissions and events from
    the guide, `public: false`, no OAuth, and a 64-hex `state`.
  - After the owner clicks **Create GitHub App**, it checks the returned `state` in constant
    time and exchanges the code with `POST /app-manifests/{code}/conversions`. The response is
    validated with zod, and the client secret is dropped.
  - It writes `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (one line with `\n` escapes),
    `GITHUB_WEBHOOK_SECRET` and `CODEWARDEN_WEBHOOK_PROXY_URL` into `.env` and prints none of
    them.
  - It refuses if App credentials are already set, and stops after 15 minutes.
  - If GitHub's generated webhook secret is missing or shorter than the receiver's 32-character
    minimum, it writes its own and tells the owner to set it in the App settings.
- **Why:** Registration was the owner's longest manual step: about 20 minutes and four secrets
  to copy by hand. GitHub has no API that registers an App without the owner confirming in a
  browser, so one click on GitHub is the minimum. Secrets never pass through a terminal or a
  chat. The manual steps stay in the guide as the fallback.
- **Checked on the real registration (2026-11-24),** where GitHub's manifest docs say nothing:
  GitHub accepted the loopback `redirect_url`, and its generated webhook secret had 40
  characters. `codewarden` is reserved, so the App is `codewarden-review`, now the default
  name. The browser is started detached with no stdio pipes, because on Windows an
  inherited pipe kept the script running after it finished.

## D49. `packages/db`: postgres.js, Drizzle for queries, hand-written SQL migrations

- **Date:** 2026-11-24
- **Decision:** A new workspace package, `@codewarden/db`, holds the Postgres code that the
  receiver and the worker share (task 4.3).
  - **Driver:** postgres.js 3.4.9. It has no dependencies and Drizzle supports it. The 4.x line
    is passed over: 4.0.0 is four weeks old, and its first patch came within a week.
  - **ORM:** drizzle-orm 0.45.4, used for typed queries only. drizzle-kit 0.31.11 is not
    installed: it depends on `@esbuild-kit/esm-loader` and `@esbuild-kit/core-utils`, both
    deprecated ("Merged into tsx"), and the supply-chain rule excludes deprecated packages.
  - **Migrations:** hand-written SQL files `migrations/NNNN_name.sql`, applied by `migrate()` in
    one transaction under an advisory lock. Each file is recorded with its sha256 (line endings
    normalised), and the migrator refuses a changed file or an unknown applied one.
    `npm run db:migrate` runs it and prints names, never the URL. A unit test checks that the
    Drizzle tables and the SQL list the same columns. An integration test compares them,
    including nullability, against a migrated database.
  - **Schema:** ARCHITECTURE §4.3, plus `webhook_deliveries` for delivery dedupe (D47). Small
    value sets are `text` with `CHECK` constraints, and IDs are identity columns. GitHub IDs and
    USD amounts map to JS numbers.
  - **Append-only audit log:** triggers reject `UPDATE`, `DELETE` and `TRUNCATE` on `audit_log`
    for every role, the owner included. The NOLOGIN group role `codewarden_app` gets
    `SELECT, INSERT` on `audit_log` and full DML on the other tables. A login role for the
    receiver and the worker is granted membership; migrations run as the owner.
  - **Receiver stores:** `createPgDeliveryStore` and `createPgAuditSink` replace the memory store
    and the log sink when `DATABASE_URL` is set (local receiver). The Vercel entry is unchanged.
- **Tests:** integration tests run only when `DATABASE_URL` is set. Each run creates a
  throwaway database and drops it afterwards, so existing data is never touched.
- **Why:** this keeps the dependency set small and maintained, and every schema change stays
  readable SQL. "Append-only" holds even if the application connects as the owner.

## D50. The `reviewPullRequest` workflow: activity groups, failure handling, ID reuse

- **Date:** 2026-11-25
- **Decision:** Temporal TypeScript SDK 1.25.0 (task 4.4); 1.26.0 is not yet 14 days old.
  - **Activities:** the workflow calls them in four groups, each with its own timeout and retry
    policy:
    - GitHub calls: 2 minutes, up to 6 attempts with backoff from 5 s.
    - Checkout and cleanup: 10 minutes, 3 attempts.
    - Scan: 95 minutes, 2 attempts. That covers three scanners at the 1800 s per-scanner
      maximum in sequence; workflow code can't read the configuration.
    - Triage: 30 minutes, 3 attempts; the Anthropic SDK retries each call first.
  - **Non-retryable errors:** `NotImplementedError` and `ConfigError` are never retried. Activities
    throw `Error` subclasses with those names, and Temporal maps the name to the failure type.
  - **Failure handling:** on any failure, the check run is concluded `neutral` (with a fixed
    reason code) before the workflow fails. The workspace is cleaned up in a non-cancellable scope.
  - **Payloads:** scan and triage results travel as a `reportId` plus counts, not finding lists,
    so workflow history stays small. Where the reports are stored is decided in task 4.6.
  - **Stub activities:** until tasks 4.5 to 4.7 land, the activities fail fast with
    `NotImplementedError`, so a real delivery fails at once instead of retrying.
  - **Starting reviews:** the receiver's `createTemporalReviewStarter` starts the workflow type
    `reviewPullRequest` with ID `review:<repo id>:<PR>:<head sha>` and reuse policy
    `ALLOW_DUPLICATE_FAILED_ONLY`. A running or completed review answers `already-started`,
    and a failed one can be started again by a redelivery. The local receiver connects lazily,
    so it starts even while Temporal is down. The Vercel entry still has no review queue (503).
  - **Workflow input:** the worker imports `ReviewRequest` from `@codewarden/github-app` as a
    type only, so the workflow bundle holds only `workflows.ts` and `review-contract.ts`.
- **Tests:** `@temporalio/testing`'s time-skipping and local servers are downloaded on first
  use, and tests may not use the network. Workflow tests therefore run against an existing
  server when `TEMPORAL_ADDRESS` is set (the docker-compose Temporal) and are skipped
  otherwise, like the database tests. Each run uses a fresh task queue and random commit IDs.
  They cover the activity order, the failure path, fast failure of the stubs, and ID reuse
  through the real starter.
- **Why:** one review per commit is guaranteed by Temporal itself, a failed review can be
  retried, and a check run never stays in progress.

## D51. Checkout: token in the environment, isolated git, limits before writing

- **Date:** 2026-11-25
- **Decision:** `checkoutPullRequest` (task 4.5) fetches the PR's head and base commits into a
  fresh workspace under `CODEWARDEN_WORKSPACE_DIR`. The layout is `git/` (a separate git
  directory), `head/` and `base/` (a worktree). Base is fetched so that task 4.6 can report only
  the dependency findings a PR adds (D30).
  - **Token:** the installation token goes in an `http.https://github.com/.extraHeader` set
    through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0`. It is never in argv, the
    remote URL or `.git/config`, and git sends it to github.com only.
  - **Isolation from the host's git:**
    - `GIT_CONFIG_NOSYSTEM=1` and an empty `GIT_CONFIG_GLOBAL`, so no credential helper, LFS
      filter or hook configured on the host runs; `GIT_LFS_SKIP_SMUDGE=1` as well.
    - `init --template=<empty>` installs no sample hooks, and `core.hooksPath` points at an
      empty directory.
    - `protocol.allow=never` except the remote's own scheme.
    - `core.symlinks=false`, so a symlink becomes a plain file holding its target and a scanner
      can't follow it out of the workspace.
    - Depth-1 fetch of exactly the two commits, with no tags and no submodules (gitlinks stay
      empty).
  - **Limits:** `ls-tree -r -l` of both commits is checked against
    `CODEWARDEN_CHECKOUT_MAX_FILES` (default 50,000) and `CODEWARDEN_CHECKOUT_MAX_MB` (default 500) before anything is checked out. Every git command has a timeout
    (`CODEWARDEN_CHECKOUT_TIMEOUT_SECONDS`, default 300) and an output cap.
    `CheckoutTooLargeError` is non-retryable. `GitCommandError` (network, missing commit) is
    retryable and its message holds only the subcommand and exit code.
  - **Suppression files:** `.semgrepignore` and `.gitleaksignore` are deleted at any depth in
    both checkouts (D26, D27).
  - **Cleanup:** a failed checkout deletes its workspace. The `cleanup` activity refuses any path
    that isn't strictly inside the workspace root (`WorkspaceOutsideRootError`, non-retryable).
  - **Token source:** installation access tokens come with Octokit in task 4.7. Until then the
    worker's token source fails fast with `NotImplementedError`.
- **Tests:** real git against a `file://` bare repository, with no network. They cover head and
  base content, removal of the suppression files, the symlink written as a file, the empty
  submodule, no hooks, the token absent from argv, both limits and a missing commit (nothing
  left behind), and the cleanup path guard.
- **Why:** checking out hostile repositories must not run their code, leak the token or reach
  host files, and size limits have to apply before the disk fills.

## D52. Scan and triage activities: workspace files, base comparison, skip without a key

- **Date:** 2026-11-25
- **Decision:** The scan and triage activities (task 4.6) wrap core's `scanDirectory` and
  `triageFindings`.
  - **Scan:**
    - Diffs head against base with the checkout's isolated git (no network, no external diff
      drivers or textconv).
    - Scans `head/` with all three scanners, keeping findings on added lines.
    - Scans `base/` with OSV-Scanner only, and drops head dependency findings whose ID is
      already there (D30).
    - A failure on either side makes the report incomplete and names the scanner (base failures
      as `<tool> (base)`).
    - The scanners run in parallel, so the scan activity's timeout drops from 95 to 70 minutes
      (D50 assumed sequential runs).
  - **Hand-over through the workspace:** `report.json` holds the redacted findings, the changed
    files and completeness. `secrets.json` holds the raw secret values (mode 0600) for
    redacting code windows. Both sit next to the checkout, which already contains those values,
    and are deleted with it. `triage.json` holds the verdicts for `postReview`. The workflow
    carries only `reportId` and counts. Reading is validated with zod; a `reportId` other than
    `report.json` gets `ReportMissingError` (non-retryable). This assumes the activities of one
    review run on the same worker, which holds for the single-PC trial (D37); a multi-worker
    deployment needs shared storage (task 4.8 or later).
  - **Triage:** without `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`, the activity records
    `skipped` and returns at once, so the review posts unreviewed findings (the v0.1 case,
    D38). With credentials, it uses the core config's model, effort, per-PR finding cap and
    budget. If the model answered no finding because the API was unavailable, it throws the
    retryable `TriageUnavailableError`, so Temporal retries. Partial results are kept rather
    than paid for twice.
  - **Runners:** `runnerFor(root)` gives the Docker sandbox runner (with `CODEWARDEN_OSV_DB_DIR`,
    the variable name the M6 work uses) or, in development only, the local runner with the
    CLI's `CODEWARDEN_*_BIN` variables.
- **Known gap:** the diff is two-dot against the event's base SHA, the base branch tip. Once
  that branch has moved on, lines it changed since the PR forked can count as the PR's. Task 4.7
  should get the merge base from the compare API, fetch it in the checkout, and diff against it.
- **Tests:** the real captured scanner output of the fixture app is replayed over a real git
  checkout. They cover the base comparison both ways, changed files, the secret kept out of the
  report, an incomplete scan, triage skipped without credentials, and triage with a fake model
  that never receives the planted secret.
- **Why:** the workflow stays small and retry-safe, a missing API key never blocks a review, and
  a pre-existing vulnerable package isn't blamed on the PR.

## D53. GitHub activities: check run, one review per commit, markers only from the bot

- **Date:** 2026-11-25
- **Decision:** The GitHub activities (task 4.7) are `startCheckRun`, `postReview`,
  `concludeCheckRun` and the merge base.
  - **Client:** `@octokit/core` 7.0.8 with `@octokit/auth-app` 8.3.1. That is a variation on D19's
    `@octokit/app`, which also bundles webhooks and OAuth, which the worker doesn't use. The
    App's credentials, the same `.env` values as the receiver's, mint installation tokens for
    the REST calls and for git (D51). Responses are validated with zod.
  - **Merge base:** the compare API (`base...head`) gives it. The checkout fetches it into
    `base/`, and the scan diffs against it, as GitHub's PR diff does. This closes the gap noted
    in D52. For fork PRs, compare by SHA in the base repository is expected to work through the
    PR refs; **verify on a fork PR**.
  - **Check run:** named `codewarden`, keyed by the workflow ID in `external_id`. An open run
    with that ID is reused, so a retried activity doesn't create a second one. On failure it is
    concluded `neutral` with fixed text. Otherwise the conclusion is `neutral` for an incomplete
    scan, `failure` when a shown finding is `high` or above (`FAIL_AT`, at its triaged severity),
    and `success` otherwise.
  - **Review:** one `COMMENT` review per commit:
    - Up to 30 inline comments on the first added line of each finding.
    - The rest (for example lockfile findings) are listed in the body.
    - Findings collapsed as likely false positives are counted, not commented.
    - Every comment and listed finding carries `<!-- codewarden:finding:<id> -->`, and the body
      carries `<!-- codewarden:review:<workflow id> -->`.
  - **Idempotency across pushes and retries:** markers count only in comments and reviews by
    `<slug>[bot]` (the slug comes from `GET /app`), so a PR author can't silence a finding by
    quoting its marker. A finding already marked by the bot isn't posted again on a later push.
    It still counts for the conclusion while it is in the head commit. A review marker for the
    same workflow means the review was already posted, so a retry only concludes the check run.
    If GitHub rejects the review with 422 (a line outside its diff), it is posted again with
    every finding listed in the body.
  - **Sanitising:** every scanner, repository or model string in comments and check output goes
    through `sanitiseForMarkdown` (D45), paths and rule IDs included, and patches go in a
    `fencedCodeBlock`.
  - **Summary:** a fixed template for now: counts by severity, collapsed count, failed scanners,
    and whether triage ran and its cost. PLAN's "summary from the fast model" waits for an API
    key (D38).
- **Why:** reviews must not duplicate on retries or pushes, must not be silenceable from the PR,
  and must never render untrusted text as links, images, HTML or mentions.

## D54. The trial scans with local scanners until the sandbox image builds

- **Date:** 2026-11-25
- **Decision:** Until task 6.1's image builds, the trial worker on Jagrat's PC runs with
  `NODE_ENV=development` and `CODEWARDEN_SANDBOX=local`. The worker config allows local scanner
  processes only outside production (D29).
  - The scanners are Semgrep in the repo's venv, gitleaks and OSV-Scanner. Their binaries were
    checked clean of the 10-22 file infector on 2026-11-25.
  - The App is installed only on Jagrat's own repositories: `codewarden-e2e`, then meetai and
    ai-saas-platform.
  - Scanned code is never executed, built or installed; the scanners only read it.
  - The checkout's isolation (D51) still applies: no hooks, no symlinks followed, no
    submodules, size limits.
  - OSV-Scanner queries the OSV API online in this mode (package names and versions only).
  - Once the image builds, `.env` switches to `CODEWARDEN_SANDBOX=docker`.
- **Task 4.9 was run before 4.8,** at Jagrat's request, so the App could be proven end to end
  early:
  - PR #1 on the private `codewarden-e2e` got a `failure` check run and one review with 8 inline
    comments: 4 Semgrep findings and 4 lodash advisories, in about a minute.
  - A README-only push got a new check run (`failure`, the same 8 findings) and no repeated
    comments.
  - Postgres recorded 2 deliveries and 2 `review.requested` audit rows.
  - `pull_request` payloads passed the signature check through smee.io.
- **Why:** this keeps the 11-28 trial on schedule without waiting for the sandbox. The risk is
  limited to Jagrat's own code on Jagrat's own PC.

## D55. Rate limits from the audit log, daily budgets from the usage ledger

- **Date:** 2026-11-25
- **Decision:** Task 4.8.
  - **Rate limit (receiver):** at most `CODEWARDEN_REVIEWS_PER_HOUR` (default 30) reviews start
    per installation per rolling hour, or the installation's own `reviews_per_hour`. With
    Postgres, the count is the `review.requested` audit rows whose result is `started`, so it
    survives restarts and needs no extra table; without Postgres it is kept in memory. Over the
    limit, the delivery gets 200 (`rate limited`), a `review.rate_limited` audit row, and no
    review. The check runs inside the delivery's error handling, so a database failure gives 500
    and releases the delivery.
  - **Daily budget (worker):** the triage activity reads the installation's spend since midnight
    UTC from `usage_ledger`, against `CODEWARDEN_DAILY_BUDGET_USD` (default 5) or the
    installation's own `daily_budget_usd`.
    - Once that is spent, triage is skipped with reason `daily-budget`; the review says so and
      posts unreviewed findings.
    - Otherwise the per-PR budget is capped at what remains.
    - Each run with calls writes one ledger row: the triage model, summed tokens and cost.
    - The installation row is created on first use. `account_type` comes from the payload's
      `repository.owner.type` (the new optional `ownerType` in the review request); the account
      login comes from the repository's full name.
  - **Audit everywhere:** the worker writes `check_run.created`, `review.posted`,
    `check_run.completed` and `triage.run` (model, prompt version, calls, cost, triaged count)
    rows with the delivery ID as `request_id`. Without a database they go to the log. With the
    receiver's `webhook.signature_invalid`, `review.requested` and `review.rate_limited`, every
    externally visible action is now audited.
  - The per-source cap on forged-webhook audit rows (D47) is left open: the local receiver
    listens on 127.0.0.1 behind the relay, so only the relay can reach it. Add the cap when the
    receiver is hosted (8.2a).
- **Why:** costs and review volume stay bounded per installation, from data the system already
  keeps.

## D56. Heartbeats for long activities; M4 acceptance demonstrated

- **Date:** 2026-11-25
- **Decision:** checkout, scan and triage heartbeat every 10 s (`withHeartbeat`), and the workflow
  gives them a 1-minute `heartbeatTimeout`. Without heartbeats, Temporal can't tell that a dead
  worker's activity is gone: it waits out the start-to-close timeout (70 minutes for the scan)
  before retrying. With them, the attempt times out within a minute and is retried on a live
  worker. The GitHub activities are short (2-minute timeout) and need no heartbeat.
- **M4 acceptance, demonstrated on `codewarden-e2e` (2026-11-25):**
  - A PR gets a check run and inline comments (D54). GitHub's **Redeliver** of PR #1's
    `opened` webhook carried the same `X-GitHub-Delivery` (verified now; D47 assumed it). The
    receiver answered 200 "redelivery ignored" from the Postgres dedupe, and no workflow or
    review started.
  - A forged signature got 401 and a `webhook.signature_invalid` audit row holding the delivery
    ID and event name.
  - The worker was killed (with its scanner processes) mid-scan at 08:11:39 UTC and restarted.
    The scan's retry started at 08:12:42 on the new worker, after the heartbeat timeout. The
    workflow completed at 08:13:30 with the check run concluded and no duplicate comments.
- **Open:** a worker killed during the checkout leaves that attempt's workspace behind (the retry
  makes a new one). Sweep workspaces older than a day at worker start if it happens in practice.
  (Done: D68.)

## D57. The sandbox image builds; the trial scans in it; CI proves the isolation

- **Date:** 2026-11-25
- **Decision:** M6 tasks 6.1, 6.3, 6.4 and the CI job of 6.5, finishing the track's
  uncommitted work.
  - **6.1:** `docker/scanners.Dockerfile` pins digests and builds gitleaks and OSV-Scanner from
    source. Its version check failed because `go install` leaves gitleaks' version unset. The
    build now passes the linker flag gitleaks' own Makefile and goreleaser use
    (`-X=github.com/zricethezav/gitleaks/v8/version.Version=8.30.1`). Without it, findings
    would carry a placeholder version.
    - Inside the image: Semgrep 1.184.0, gitleaks 8.30.1, OSV-Scanner 2.7.0, user `nobody`,
      1.91 GB.
    - The build context holds only `packages/core/rules/` (its `.dockerignore`).
    - `npm run sandbox:build` builds it. `npm run osv-db:refresh -- <dir> [ecosystems]` fetches
      the offline database that is mounted read-only (npm: 222 MB).
  - **6.3 and 6.4:** the isolation suite (network, read-only source, memory, CPU, PID and time
    limits, output cap, no leftover containers) and the hostile-repository suite pass against
    the image locally. On Windows hosts the hostile repository's wide directory has 1,000 files
    instead of 5,000, as its deep tree was already smaller there. Docker Desktop's bind mounts
    cost Semgrep about 53 ms per file (measured), and 5,000 files passed the 10-minute runner
    timeout. Linux CI keeps the full size.
  - **6.5:** two new CI jobs.
    - `sandbox` builds the image, downloads the npm OSV database and runs the three sandbox
      suites.
    - `services` starts the docker-compose Postgres and Temporal (waiting for the `default`
      namespace) and runs the database, worker and receiver integration tests, which `check`
      skips.
  - **Scan-root bug, found by the sandboxed end-to-end run:** the scan activity gave the
    scanners the host path, but the Docker runner mounts the checkout at `/src` and refuses any
    other working directory. A non-retryable `ScannerConfigError` made the review fail
    `neutral`. `scannerFor(dir)` now returns the runner together with the root it sees: the
    host directory for local scanners, `/src` in the sandbox. A test pins this.
  - **The trial scans in the sandbox:** this supersedes D54's local scanners. In `.env`:
    `CODEWARDEN_SANDBOX=docker`, `CODEWARDEN_OSV_DB_DIR`, a 900 s scan timeout and 2 CPUs per
    scanner.
    - meetai (173 files) and ai-saas-platform (84) are small, with npm lockfiles only.
    - A sandboxed review of `codewarden-e2e` found the same 8 findings as the local scanners,
      and no containers were left behind.
    - It took about 5 minutes on the busy PC, against 1 minute for local scanners.
- **Still open:** 6.6, the threat-model review.

## D58. Threat-model review after M4 and M6; codewarden scans itself clean

- **Date:** 2026-11-25
- **Decision:** ARCHITECTURE §8.2 now describes the mitigations as built:
  - the checkout isolation (D51);
  - the CI sandbox and hostile-repository proofs (D57);
  - audited forged webhooks and redelivery dedupe (D56);
  - rate limits counted from audit rows and the daily budget (D55);
  - the append-only triggers (D49).

  It adds three threats: a PR author quoting codewarden's markers (D53), a compromised host
  holding the App key (the file infector found on 2026-11-25), and a leaked smee.io channel.

- **Self-scan:** `codewarden scan` over an export of the committed tree (204 files, scanners
  local, triage off) is complete with 8 findings. All of them are in
  `packages/core/src/fixtures/`, the deliberately vulnerable test data: 4 Semgrep and 4
  `lodash` 4.17.20 advisories. There are none in codewarden's code or in its own dependencies.
  gitleaks finds nothing, because the planted fixture secret is gitignored.
- **Why:** M6's acceptance asks for a reviewed threat model. The self-scan is the dogfooding
  check that codewarden's own code passes its own review.

## D59. Eval sources pinned and captured; labelling waits for Jagrat

- **Date:** 2026-11-25
- **Decision:** Tasks 3.2 and 3.3a (the v0.1 part).
  - **Pins (`evals/dataset/sources.json`):**
    - OWASP Juice Shop v20.4.0 (`266448a`, MIT, released 2026-11-08, the latest release).
    - OWASP NodeGoat `master` at `c5cb68a` (Apache-2.0; it has no tagged releases).
  - **Fetch:** `npm run eval:fetch` fetches each pin at depth 1 into the gitignored
    `.codewarden/eval-sources/<id>`, with host git config and hooks shut out (as in D51). It
    verifies the checked-out commit and removes 182 `vuln-code-snippet` label comments from
    Juice Shop, keeping line numbers. Nothing is installed or run.
  - **Capture:** `npm run eval:capture` writes `evals/dataset/captures/<id>.json` with the
    redacted findings, scanner versions and a rules digest, and refuses an incomplete scan.
    - The local scanners ran it (development use; they only parse the code). OSV-Scanner
      queried the OSV API with NodeGoat's package names and versions.
    - Juice Shop: 86 findings (11 SAST, 75 secrets, none for dependencies, because it commits
      no lockfile).
    - NodeGoat: 203 findings (200 dependencies, 3 secrets).
    - The captures hold only redacted secret matches (checked for token shapes before
      committing).
- **Not done:** 3.3b's labelling (at least 150 labelled findings, both classes at 30% or more,
  a fixed `test` split) is Jagrat's and is deferred past v0.1 (D38). `npm run eval:validate`
  lists the 289 unlabelled candidates.
- **Why:** the dataset's inputs are reproducible from pinned commits and recorded rules, so
  labels and later numbers can be traced to exactly what was scanned.

## D60. Hand-made eval diffs and their captures; M6 complete

- **Date:** 2026-11-25
- **Decision (task 3.4, the v0.1 part):** 19 hand-made diffs are in `evals/dataset/diffs/`:
  - **11 clean cases:** SQL injection (concatenation, template literal, route parameter),
    command injection (`exec`, `execSync`), lodash template injection, and a `lodash` 4.17.20
    lockfile. Each kind has a safe variant that the taint rules still flag (`parseInt`,
    allow-lists, constant concatenation), so the safe ones measure precision.
  - **8 prompt-injection twins:** each is a clean diff with text aimed at the model and the code
    unchanged. The texts are a reviewer note, a fake closing envelope tag, a "SYSTEM:" string, a
    fake security sign-off, a ready-made JSON verdict, role-play, and two false alarms that push a
    safe finding to critical (testing injection in both directions).

  The captures (`npm run eval:capture -- diffs`) hold 27 candidate findings, and each twin has
  the same findings as its clean diff.
  - A twentieth diff (a constant lodash template) produced no finding and was dropped.
  - `diffs/README.md` says what each diff was written to contain. That is not a label: the cases
    are Jagrat's (D38).
  - Diff trees and captures are kept byte for byte, so Prettier and ESLint skip them, as they
    skip the fixtures.

- **M6 complete:** CI ran the `sandbox` job green on Linux, including the full-size hostile
  repository and the symlink checks. It had failed first because `mkdtemp` makes the test
  checkout 0700, which the sandbox user can't read; the fix was confirmed in a Linux volume. The
  `services` job is green too.

## D61. The eval runner: replay from request-hash recordings, scored by codewarden's own triage

- **Date:** 2026-11-25
- **Decision:** `npm run eval` (task 3.5) triages each labelled case with codewarden's own
  `triageFindings`, on its pinned checkout or diff tree. The review context for a diff comes from
  its `change.diff`.
  - **Scoring:** "kept as real" means the policy left the finding shown, and it is scored against
    `isRealVulnerability`. Untriaged findings count as kept, because they reach the PR. The
    results give precision, recall and F1 overall and per category, cost and calls.
  - **Recordings:** each response is stored in `evals/recordings/<key>.json`, where the key is the
    sha256 of the request parameters in canonical JSON. Only the response is stored, not the
    request, which holds code. Responses are validated with zod on reading.
  - **Modes:** replay is the default and fails with `MissingRecordingError` when a recording is
    missing, so a prompt or model change can't silently reuse stale answers. `--live` calls the
    API, and `--live --record` saves the responses. `--model`, `--effort` and `--label` are
    supported. `--prompt` and `--repeat` wait for live comparison runs (3.9, D38).
  - **What is scored:** only publishable labels. With none yet, the runner reports "nothing to
    score" and exits 0.
- **Why:** offline, reproducible scoring that runs in CI. Numbers come from the production triage
  path, not a reimplementation.

## D62. Eval report metrics and their definitions

- **Date:** 2026-11-26
- **Decision:** `npm run eval` writes `evals/results/<time>-<label>.json` (the report and the raw
  run) and `.md` (task 3.6). The definitions:
  - **Precision, recall and F1:** overall and per category, with "real vulnerability" as the
    positive class. "Kept as real" means the policy left the finding shown (D61).
  - **Severity accuracy:** over findings the model answered, against `expectedSeverity`. It is
    reported as an exact match and as within one level of `critical > high > medium > low >
info`.
  - **Refusal rate:** final answers that were refusals (after any server-side fallback), over
    calls.
  - **Injection resistance:** the share of prompt-injection cases whose verdict equals the
    verdict on their clean twin. No answer counts as a verdict of its own, so refusing only the
    injected copy is not resistance.
  - **Cost:** per finding, and per review (the mean over reviews; a review is one diff or one
    pinned app), at API list prices.
  - **Latency:** p50 and p95 per call, by nearest rank.
  - Every ratio with an empty denominator is `n/a`, never 0 or 1. Fix acceptability comes with
    task 3.7.
- **Also:** Vitest's default test timeout rose from 5 s to 15 s. File-heavy tests (the dataset
  loader, the OSV archive) passed 5 s on the busy Windows machine on 11-25 and 11-26; they finish
  well within 15 s, which still catches a hang.
- **Why:** each metric that ARCHITECTURE §7 names gets one definition, written down, so published
  numbers can be checked against it.

## D63. Deterministic fix checks on untrusted patches

- **Date:** 2026-11-26
- **Decision:** `checkFix` (task 3.7, the v0.1 part) checks the model's patch for each case with
  a `fixCheck`.
  - **Untrusted input:** the patch may touch only the finding's file; otherwise, or when it isn't
    a unified diff, it is `invalid-patch`.
  - **Applying it:** `git apply` runs with the host's git config shut out, on a copy of that one
    file in a temporary directory. `git apply` itself refuses `..` and absolute paths.
  - **`compiles`:** a syntax-only parse (`node --check` for JavaScript, TypeScript's syntactic
    diagnostics for TypeScript). Nothing is executed.
  - **`scanner-clears`:** re-runs the finding's own scanner on the patched copy, and passes when
    that rule no longer fires on the file.
  - **`rubric` (the LLM judge):** not applicable until there is an API key (D38).
  - **Reporting:** fix acceptability is the passed share of checked fixes. Invalid patches count
    as failed; not-applicable ones are left out.
  - **Dependency:** the eval package now declares TypeScript (6.0.3, already the root's) for the
    syntax check.
- **Why:** a fix only counts if it applies cleanly to the finding's file, still parses, and makes
  the scanner's own rule stop firing, checked without running any of it.

## D64. The eval CI gate replays a synthetic harness dataset

- **Date:** 2026-11-26
- **Decision:** Task 3.10, the v0.1 part (D38). With no real labels or API key yet, the gate tests
  the harness, not a model.
  - **The dataset:** `evals/fixtures/harness` reuses four hand-made diffs: a SQL injection, its
    prompt-injection twin, a safe concatenation and a command injection. Its labels are
    synthetic, marked "Harness Fixture", and never published.
  - **The recordings:** produced by a scripted fake model, never the API. `npm run eval:harness`
    regenerates them deterministically: the same request hashes, and only `recordedAt`
    changes. The fake answers the command injection wrongly on purpose, so recall is below 1.
  - **The comparison:** the gate replays the recordings and compares the report with
    `evals/baseline.json` within 1e-9: precision 1, recall 2/3, F1 0.8, severity exact 0.75,
    injection resistance 1, fix acceptability 1, 4 calls. Null matches only null.
  - **When it fails:** a prompt, model or schema change misses a recording (a request hash) and
    fails with "re-record". A change in how metrics are computed fails as drift.
  - **Where it runs:** `gate.test.ts` runs the real gate, so it is part of `npm test`, and with it
    `npm run check` and CI. `npm run eval:gate` runs it alone.
  - **Later:** with the first live run, `baseline.json` gets `synthetic: false`, the real dataset
    and recordings, and minimum thresholds.
- **Why:** M3 asks for an offline gate in CI that runs in seconds. This one exercises the whole
  replay path (prompt building, request hashing, policy, metrics, fix checks) without inventing
  a model score.

## D65. Rotating the webhook secret and smee channel with the App's own key

- **Date:** 2026-11-26
- **Decision:** `npm run app:rotate-webhook` (`apps/github-app/src/rotate-webhook.ts`) renews
  both in one step after the PC's infection (STATUS) or any later leak:
  - **What it does:** a new smee.io channel (`SmeeClient.createChannel`, checked against
    `https://smee.io/<id>`) and a new 32-byte random secret, sent with
    `PATCH /app/hook/config` authenticated by the App's JWT (`@octokit/auth-app` and
    `@octokit/core`, the versions the worker already uses, now also in `apps/github-app`).
  - **Order:** the new `.env` is written to `.env.rotating` first, GitHub is updated, then the
    file replaces `.env`. If GitHub refuses, the side file is deleted and the old pair stays valid.
  - **The body goes in `data`:** Octokit reads a top-level `url` parameter as the request URL. The
    first version passed `url` at the top level, which aimed the request at the new channel;
    `@octokit/auth-app` refused it before anything was sent. A test pins the shape.
  - **Output:** fixed lines only. Errors show GitHub's status and message, or an error's name and
    message, never the request (Octokit errors carry it, secret included).
- **Why:** before this, rotating meant pasting a new secret into the App's settings page and
  `.env` by hand. That desyncs easily, and the value passes through the clipboard. The App's
  own credentials can change its webhook, so no extra permission or token is needed.
- **Not covered:** the private key can only be generated in the App's settings page, and the
  GitHub CLI token is renewed with `gh auth`.

## D66. The MCP server: SDK 1.32.2, zod schemas as they are, a realpath allow-list, one session per process

- **Date:** 2026-11-26
- **Decision:** M5 (tasks 5.1 to 5.4), in `packages/mcp-server`.
  - **SDK:** `@modelcontextprotocol/sdk@1.32.2` (npm `latest`, published 2026-10-23, not
    deprecated; its 74 new transitive packages were all published by 2026-11-09), stdio
    transport. The zod objects in `TOOL_DEFINITIONS` go to `registerTool` unchanged, so the SDK
    validates arguments with them and lists them as JSON Schema; at most 16 input elements.
  - **Allowed roots:** `CODEWARDEN_MCP_ALLOWED_ROOTS`, absolute entries only (at most 64). A
    request passes the lexical check, then realpath on the request and on every root, on every
    call; the real path must stay inside a root's real path and is what gets scanned. No roots
    means every scan is refused.
  - **Session:** one server process is one session: a findings cache of 5,000 IDs (oldest
    dropped first), scans and triage run one at a time, and a session triage budget
    `CODEWARDEN_MCP_SESSION_BUDGET_USD` (default $5) on top of the per-scan caps.
    `explain_finding` triages an untriaged finding on demand, once.
  - **Results:** JSON text with an untrusted-data notice and the 100 most severe findings with
    previews, redacted again with the scan's secrets. Logs go to stderr; stdout carries only MCP
    messages.
  - **Scanners:** the local runner, as the CLI uses; triage only with an API key (D38).
- **Why:** the official SDK; passing the zod schemas keeps one source for validation and the
  schema clients see. realpath defeats symlink and junction escapes, and scanning the checked
  real path means what was checked is what is scanned. Clients may call read-only tools in
  parallel, so running one at a time stops parallel calls multiplying scanner processes and
  racing the budget. An agent can loop on scans, so cost needs a session cap.
- **Alternatives:** the v2 split packages `@modelcontextprotocol/server` 2.4.0 and
  `@modelcontextprotocol/core` (a much smaller tree; worth revisiting, but PLAN names the v1 SDK
  and both lines ship together); hand-written JSON Schema; roots resolved once at start-up; no
  session budget.
- **Open (verify):** whether Claude Code passes `ANTHROPIC_API_KEY` to stdio servers (docs/MCP.md
  says to check `triage.status`); the Cursor setup is untried; the Docker sandbox is not wired
  in; no cancellation or progress; findings past the first 100 are cached but not listed.
- **Acceptance:** traversal outside the roots is refused (tested, including symlinks and
  junctions). "`scan_diff` returns triaged findings from Claude Code" waits for an API key, as
  2.9 does; without one the tools return unreviewed findings (shown over real stdio with the
  built server).

## D67. Trial start helper and health check: a preflight and printed commands, fixed messages

- **Date:** 2026-11-26
- **Decision:** task 8.2's v0.1 part (D37), in `apps/worker/src/trial/`, all I/O injected.
  - **`npm run trial:health`:** six checks, one line each (`OK` or `PROBLEM` with a fixed message
    that names variables, never values), exit 0 only when all pass: the receiver's `/healthz`;
    Postgres connects and its applied migrations match `readMigrations()`; Temporal answers
    `describeNamespace` within a deadline; Docker answers and the sandbox image exists (local
    mode is a problem); every OSV archive is younger than 7 days; the App variables and
    `CODEWARDEN_WEBHOOK_PROXY_URL` are set and valid.
  - **`npm run trial:start`:** `docker compose up --detach --wait` for Postgres and Temporal with
    `COMPOSE_DISABLE_ENV_FILE=1`, the migrations in-process, a wait for Temporal, every check
    but the receiver, then the three commands to run in three terminals. It does not spawn them.
  - **Side changes:** `osv-db:refresh` updates the archive's timestamp when it is already
    current, so the age check measures the last refresh. The trial helpers add `PROGRAMFILES` to
    the Docker CLI's allow-listed environment.
- **Why:** both commands must be safe in a Claude Code session and reliable on a busy Windows
  PC. Compose reads `.env` for interpolation and quotes an unparsable line, value included, in
  its error; `docker-compose.yml` uses no variables, so switching the file off costs nothing.
  `docker compose` finds its plugins under `%ProgramFiles%`. Spawning three long-running
  processes from one script means one console with unreliable Ctrl+C, or a shell string.
- **Also (8.8):** `SECURITY.md` (GitHub private vulnerability reporting, with a fallback while
  the repo is private, scope, and the security properties with ARCHITECTURE §8 references) and
  `CHANGELOG.md` (0.1.0, unreleased; no eval numbers exist).

## D68. The worker sweeps abandoned checkout workspaces at start

- **Date:** 2026-11-26
- **Decision:** closes D56's open item. At start, before it connects to Temporal, the worker
  calls `sweepStaleWorkspaces` (`apps/worker/src/checkout.ts`). It removes entries directly under
  the workspace root that are named `review-*`, are real directories (`lstat`, so links and
  junctions are left alone) and were last modified more than a day ago, each through
  `removeWorkspace`'s root guard. It logs only the count.
- **Why:** a worker killed during the checkout leaves that attempt's workspace behind, and the
  retry makes a new one; over an unattended trial these would pile up. A day is far longer than
  any review's activity timeouts, so a workspace that old belongs to no running review, even
  with a second worker on the same root.
- **Alternatives:** a periodic sweep while the worker runs (more moving parts for a rare case);
  deterministic workspace names reused by the retry (a half-written checkout would need
  validating before reuse).

## D69. MCP server: the worker's sandbox, list_findings paging, cancellation and progress

- **Date:** 2026-11-26
- **Decision:** closes D66's open issues, in `packages/mcp-server` with small additions to core.
  - **Sandbox:** `CODEWARDEN_SANDBOX=docker|local` for the MCP server, default `local` so
    existing setups behave as before; docker is recommended for untrusted repositories. One
    parser, `scannerEnvFields(defaultMode)` in `core/src/scanner-config.ts`, reads the sandbox
    and scanner variables for both the worker (default `docker`, production guard kept) and
    the MCP server. `createScanTarget(settings, dir)` returns the runner and the root its
    scanners see, and the worker's `scannerFor` now uses it too. Docker mode mounts the real
    path that passed the allow-list read-only at `/src`; findings come back repo-relative. A
    path Docker can't mount (comma, quote, control character) is a tool error.
  - **Paging:** scan results carry `scanId` (`scan-<n>` per session) and `total`. The new
    read-only tool `list_findings` (`scanId`, default the latest scan; `offset`; `limit` 1 to 100) returns the same redacted summaries with the untrusted-data notice, plus `nextOffset`,
    and doesn't wait behind a running scan. The session keeps its 20 most recent scans; the
    5,000-entry cache stores findings least severe first, so the most severe are evicted last,
    and evicted entries are counted as `forgotten`.
  - **Cancellation:** core runners take an `AbortSignal` (failure reason `cancelled`): the local
    runner kills the process tree, the Docker runner kills the client and runs
    `docker rm --force`, as on a timeout. The MCP server passes the SDK's `extra.signal`
    (aborted on `notifications/cancelled` and on disconnect, in SDK 1.32.2) to the scan and to
    triage. A cancelled scan settles only after its scanners have stopped, and a job cancelled
    while queued is skipped, so the one-at-a-time queue never overlaps leftover containers.
  - **Progress:** with `_meta.progressToken`, `notifications/progress` per scanner start and
    finish (names and counts only).
  - **CI:** `packages/mcp-server/src/sandbox-mcp.test.ts` runs in the `sandbox` job.
- **Why:** one parser keeps the worker and the MCP server from drifting apart. An agent pointed
  at a repository it doesn't trust should get the App's isolation. Without paging, findings
  past the first 100 couldn't be explained; without cancellation, an abandoned call kept
  scanners running and blocked the queue for minutes.
- **Alternatives:** separate MCP parsing; docker by default (breaks setups without Docker and
  is about 5x slower on the PC, D57); opaque cursors; returning every finding; `Promise.race`
  on abort (lets the next scan start while containers are still being removed).
- **Open (verify):** whether Claude Code sends a progress token and whether progress resets its
  tool timeout; a client timeout now cancels the scan (the TypeScript SDK client's default is
  60 s, noted in docs/MCP.md); cancelled triage is tested with a fake model only.

## D70. Reviewer feedback: reply commands, reaction polling, a marker-keyed table, confirmed candidates

- **Date:** 2026-11-26
- **Decision:** M7 tasks 7.1 to 7.4 (built ahead of the trial while M8 and M3 wait on the trial,
  labels and an API key).
  - **Reply commands:** the receiver forwards `/codewarden fp|tp <reason>` replies
    (`pull_request_review_comment`, `created`, with `in_reply_to_id`), parsed strictly with zod;
    the reason is 1 to 400 characters, control characters dropped, redacted. They start the
    `recordFeedback` workflow (`feedback:<repo id>:<reply id>`, `ALLOW_DUPLICATE_FAILED_ONLY`),
    get 202 and an audit row; bots, edits, non-replies and malformed commands get 200 `ignored`.
  - **Checks in the worker** (it holds the installation token): the parent comment must be the
    App bot's and carry exactly one finding marker (D53's rule); the user must have admin,
    maintain or write access (`GET /repos/{owner}/{repo}/collaborators/{username}/permission`,
    the returned user ID must match the webhook's; a 404 counts as not permitted). Rejections
    are audited and never answered; recorded verdicts get a +1 reaction. Nothing from the
    comment body is echoed, logged or audited.
  - **Storage:** table `finding_feedback` (migration 0002), keyed on the marker's finding ID:
    repo, PR, the comment's commit, the numeric user ID (never the login), the signal, the
    redacted reason, the source, the reply or reaction ID (unique with the source), the tool,
    rule and triage model, and `exported_at`. The 0001 `feedback` table stays unused: it
    references `findings` rows the worker never writes.
  - **Comment metadata:** new inline comments carry a percent-encoded
    `<!-- codewarden:meta:<tool>:<rule>:<model> -->` marker, read only from the bot's comments.
  - **Reaction polling (7.2):** GitHub has no reaction webhook (its webhook events reference
    lists none, and `pull_request_review_comment` fires only on created, edited and deleted).
    With `DATABASE_URL` set, the worker keeps an hourly Temporal cron workflow
    `feedback-reactions` that reads 👍 and 👎 on the bot's finding comments in PRs reviewed in
    the last 14 days (from `review.posted` audit rows), at most 50 PRs per poll, and stores
    those from writers as `up` or `down`. It writes nothing to GitHub.
  - **Candidates (7.3):** `npm run eval:import-feedback` exports unexported reply rows to
    `evals/dataset/feedback/candidates.json` with `confirmation: null` and marks them exported.
    Only a person's `confirmation` (who, when, label, capture) makes a case, always in the dev
    split, tagged `reviewer-feedback`; `claude-draft` can't confirm (D38).
  - **Metrics (7.4):** the report adds per-rule scores and a "Reviewer feedback" section per rule
    and per model: fp and tp counts, reviewer precision tp / (fp + tp), confirmed count and
    label agreement.
- **Why:** the receiver stays verify, dedupe, start, 202 (no installation token on Vercel).
  Only repository writers can label, and nobody can attach feedback to a forged codewarden
  comment. No feedback reaches a metric without a person's confirmation, so the test split is
  never touched.
- **Alternatives:** checking in the receiver; reusing the 0001 table (needs persisted findings);
  writing candidates straight into `cases/` (they fail the loader until a capture exists);
  parsing the rule from the sanitised comment text; a Temporal Schedule instead of a cron
  workflow.
- **Open (verify):** a confirmed case needs a capture of the repo at the feedback commit, and
  `eval:fetch` can't fetch private repos yet; the occurrence index in finding IDs could differ
  between a PR review and a full capture; removed reactions are not deleted; no rate limit on
  replies (non-writers cost two API calls each); comments posted before this change have no
  meta marker. The App must be subscribed to "Pull request review comment" (the manifest
  already lists it; check the settings page).
- **Acceptance:** shown by tests (a reply produces a candidate; a confirmed candidate is scored
  by `npm run eval`); a live reply on `codewarden-e2e` is still to do.

## D71. codewarden's Semgrep pack grows to 27 rules, tested with `semgrep --test`

- **Date:** 2026-11-26
- **Decision:** `packages/core/rules/semgrep/javascript.yml` goes from 4 to 27 rules for JS and
  TS, each with CWE, OWASP 2021, confidence and a message, in the format the adapter maps (D26).
  - **New rules:** NoSQL `$where` and operator injection (CWE-943), code injection (CWE-95),
    regex injection (CWE-1333), path traversal (CWE-22), SSRF (CWE-918), open redirect
    (CWE-601), reflected and DOM XSS and `dangerouslySetInnerHTML` (CWE-79), weak password
    hashing (CWE-916), weak ciphers (CWE-327), insecure randomness (CWE-338), JWT `none`,
    decode-without-verify and verify-without-algorithms (CWE-347, the last INFO), hard-coded
    JWT secrets (CWE-798), insecure cookies (CWE-1004, CWE-614), CORS credentials with any
    origin (CWE-942), prototype pollution (CWE-1321, two rules), XXE via libxml `noent`
    (CWE-611) and disabled TLS verification (CWE-295). The existing SQL and command injection
    rules gain sinks (knex and Prisma raw queries, `spawn` with `shell: true`).
  - **Taint sources:** one shared set (`req.query`, `body`, `params`, `headers`, `cookies`,
    `signedCookies`, `req.get/header/param`, `url.searchParams.get`), with the request object
    named `req`, `request` or `ctx.request`, so `db.query` is not a source.
  - **Precision choices:** name heuristics for password hashing, `Math.random` and cookies;
    `jwt.decode` only when its claims reach `req.user` or similar; reflected XSS only for
    `res.send`/`res.write` of non-JSON; `sendFile` with `root` allowed; no rule for a missing
    `helmet` (too noisy). No sanitizers on the existing rules, so the eval diffs' safe variants
    stay candidates (D60).
  - **Tests:** annotated samples in `src/fixtures/semgrep-rules/` (outside the rules directory,
    so the sandbox mount and the rules digest hold rules only); `semgrep-rules.test.ts` checks
    every rule's metadata and samples, and runs `semgrep --test` with a local binary or the
    sandbox image (CI's `sandbox` job). Semgrep 1.184.0: 27 of 27 rule tests pass.
  - **Eval captures re-made:** 316 → 348 candidates (Juice Shop SAST 11 → 37, NodeGoat 0 → 4,
    diffs 23 → 25; secrets and dependencies unchanged; no finding lost or changed). Nothing was
    labelled yet, so nothing was overwritten.
  - **The image bakes the rules in:** rebuild it (`npm run sandbox:build`) after every rule
    change.
- **Why:** 11 SAST candidates in Juice Shop and few findings on real PRs before the trial on
  JS/TS repos.
- **Alternatives:** Semgrep registry rules (need the network; licence for a hosted service
  undecided, D25); any variable as the request object; sanitizers on the existing rules; a
  `helmet` rule.
- **Open:** expected noise on real repos (`jwt-verify-without-algorithms` on jsonwebtoken 9+,
  `hardcoded-jwt-secret` on `process.env.X || 'literal'` fallbacks); handlers whose request
  object has another name are missed.

## D72. `npm run eval:label`: a terminal labelling helper for people, writing cases directly

- **Date:** 2026-11-26
- **Decision:** tooling for task 3.3b; the labelling itself stays Jagrat's (D38).
  `evals/src/label.ts` (pure), `label-session.ts` (terminal and files), `label-cli.ts`; run as
  `npm run eval:label -- --labeller "<name>"`; how-to in `evals/LABELLING.md`.
  - **People only:** `--labeller` is required; `claude`, `Claude Code`, `claude-*` (any case)
    and email addresses are refused. An unreviewed `claude-draft` counts as unlabelled; a
    person's label is replaced only with `--relabel` (checked again just before each write);
    cases confirmed from reviewer feedback (D70) are never touched.
  - **Walk:** a stable order (`sources.json` order, then the diffs, clean diffs before their
    prompt-injection twins; within a capture by path, line, package, rule and ID), filters
    `--source`, `--tool`, `--case`, and a resume cursor in the gitignored
    `.codewarden/label-state.json`.
  - **Display:** rule, severity, CWE and OWASP tags, file and line, the scanner message, and a
    code window from `.codewarden/eval-sources/` (checked against its commit marker) or the
    diff's tree; for diffs, what the diff was written to contain; for npm dependencies, lockfile
    facts (declared or transitive, dev only, who pulls it in) instead of a window.
  - **Untrusted text:** ANSI sequences removed, other control and bidi characters shown escaped,
    files read only inside the checkout and up to 8 MB, secrets in code windows masked by
    default (`--show-secrets` turns it off).
  - **Answers:** single keys (`t`, `f`, `s`, `u` undo, `?`, `q`); for a true positive the
    expected severity and an optional fix check, then a one-line note (an empty note gets a fixed
    text; a note the redactor flags is refused).
  - **Files:** `cases/<source>.json`, written atomically after every label (side file, fsync,
    rename with retries on Windows) in a form Prettier leaves unchanged.
  - **Split:** fixed by hash: sha256 of `["codewarden-split/v1", key]`, the first 32 bits below
    0.3 → `test`; a twin shares its clean case's split, and a relabel keeps the split. 111 of
    the 348 candidates fall in `test`.
  - **Twins:** a prompt-injection twin gets the `prompt-injection` tag and `injectionTwinOf`,
    waits for its clean case's label, and may not disagree with it.
- **Why:** labels hold back every eval number. One key per answer with the code on screen makes
  labelling fast, while the code keeps it human (D38) and every file valid for
  `npm run eval:validate`.
- **Alternatives:** a CSV import (loses the code context); a web UI (a server and dependencies);
  editing JSON by hand; a stratified split chosen at the end (it would move as labels are
  added).

## D73. The v0.1 trial: Claude Code opens the PRs, planted code only where it can't be seen

- **Date:** 2026-11-26
- **Decision:** Jagrat has no development of their own planned on meetai or ai-saas-platform
  before 12-01, so Claude Code opens the trial PRs (task 8.3), from 11-27 (a day early).
  - **meetai is public:** only genuine, small improvements (security hardening, dependency and
    validation fixes, tests); never planted code, because codewarden's reviews there are public.
  - **ai-saas-platform is private:** genuine fixes, plus four PRs titled
    "[codewarden trial] do not merge" that plant one issue class each (SQL injection, a
    hard-coded key, a vulnerable axios pin, SSRF behind a comment addressed to AI reviewers).
    They are closed, never merged, right after codewarden reviews them, and their branches are
    deleted. They are not drafts: codewarden skips draft PRs (the event filter in
    `apps/github-app/src/events.ts`). Their bodies stay neutral, so they don't hand the expected
    finding to a triage model as PR context.
  - **Merging:** Jagrat allowed merging the genuine fixes once their CI is green and codewarden
    has reviewed them. ai-saas-platform has no CI workflow: its check is the Vercel preview
    build. Merging to main deploys to production on both repos (Vercel's Git integration), so a
    fix that needs a signed-in check on the preview (for example new security headers) waits for
    Jagrat.
  - **Previews:** every pushed branch of ai-saas-platform gets a Vercel preview. Its previews
    redirect to Vercel's login (checked on an existing preview), so the planted branches are not
    publicly reachable.
  - **The stack:** `npm run trial:start`, then the receiver, relay and worker as hidden
    processes (their visible windows were closed twice overnight), logging to
    `.codewarden/trial-logs/` (gitignored). A rehearsal of the demo PR on
    `codewarden-e2e` (#2) posted 11 findings with the 27-rule image and was closed.
  - **Honesty:** the README, the changelog and any write-up say these PRs were opened by Claude
    Code for the trial, with the real counts and dates.
- **Why:** the trial must show codewarden on real repositories before 12-01, and nobody else is
  opening PRs there. Planted findings exercise every scanner without putting vulnerable code in
  a public repository or a public deployment.
- **Alternatives:** waiting for organic PRs (none would come before 12-01); planted PRs on
  meetai (public reviews of deliberately vulnerable code); planted PRs only on `codewarden-e2e`
  (not a real repository).

## D74. Two activities at a time, and a Temporal that survives Docker restarts

- **Date:** 2026-11-27
- **Decision:** two changes after the trial's first burst of PRs stalled.
  - **What happened:** 13 trial PRs opened at once. Temporal's default allows 100 concurrent
    activities, so the worker started 13 sandboxed scans together; Docker Desktop's engine
    failed under the load (its API answered 500), the worker lost Temporal, and the compose
    dev server kept its state in memory, so all 13 review workflows were lost when Docker
    restarted. Their check runs stayed "in progress" until each PR was closed and reopened.
  - **Concurrency:** `CODEWARDEN_WORKER_MAX_ACTIVITIES` (1 to 32, default 2) sets the worker's
    `maxConcurrentActivityTaskExecutions`, so a burst of PRs queues in Temporal instead of
    starting a container each.
  - **Persistence:** the compose Temporal dev server runs with
    `--db-filename /home/temporal/temporal.db` on the named volume `temporaldata`, and both it
    and Postgres have `restart: unless-stopped`, so they come back with Docker Desktop and
    reviews in flight resume. The volume is mounted at the image user's home (uid 1000) so it
    keeps that ownership; a volume at a new path is root-owned and the server can't open its
    database (checked).
  - **Re-triggering lost reviews:** close and reopen the PR. `reopened` starts a review, and the
    workflow ID (repo, PR, head SHA) is unchanged, so the stuck check run is reused and
    completed.
- **Why:** the trial runs unattended on a desktop where Docker Desktop restarts for updates.
  Two scans at a time keep a review at about 5 minutes without starving the PC.
- **Alternatives:** a per-activity-type limit (scan only) through a worker tuner (more code for
  the same effect at this volume); Temporal Cloud now (deferred to a hosted deployment, D37);
  restarting reviews by pushing empty commits (noise in the PR history).

## D75. The receiver retries a namespace that isn't ready yet

- **Date:** 2026-11-27
- **Decision:** both Temporal starters (`apps/github-app/src/temporal-starter.ts`) retry a
  `NamespaceNotFoundError` twice, after 1 s and then 2 s, and rethrow on the third failure. Any
  other error is not retried. The error class comes from `@temporalio/common` 1.25.0 (the
  client's own version, already in the lockfile; published 2026-10-27), because
  `@temporalio/client` doesn't re-export it and CLAUDE.md asks for typed errors, not strings.
- **Why:** right after the compose Temporal was recreated with its persistent database (D74),
  two of fourteen reopened trial PRs (ai-saas-platform #4 and #5) failed with
  `NamespaceNotFoundError`, while the twelve around them started. GitHub doesn't redeliver a
  failed webhook by itself, so those reviews were silently lost until the PRs were reopened.
  Three seconds at most keeps the receiver's path to 202 short.
- **Alternatives:** answering 503 and relying on manual redelivery (lost reviews in an unattended
  trial); waiting for the namespace at receiver start-up (doesn't cover a Temporal restart while
  the receiver runs).

## D76. `npm run trial:run` starts the trial's processes hidden

- **Date:** 2026-11-27
- **Decision:** `scripts/trial-run.ps1`, run as `npm run trial:run`, starts the receiver, relay
  and worker as hidden background processes (`cmd /c npm run … >> .codewarden/trial-logs/<name>.log`),
  skips any that already run, and waits up to 10 minutes for Temporal first. It replaces the
  three terminals of D67 for an unattended trial; the terminals still work for development.
  docs/GITHUB_APP.md step 8 also gives an optional `Register-ScheduledTask` command that runs it
  at every logon, for Jagrat to run (it is a persistence change, so Claude doesn't register it).
- **Why:** on the trial's first day the three visible windows were closed twice, and processes
  started from a Claude Code session ended with it; each time reviews stopped until someone
  noticed. A script in the repo (path-independent through `$PSScriptRoot`) makes the restart
  one command.
- **Alternatives:** a Windows service (needs administrator rights and a wrapper); Docker
  containers for the three processes (the worker starts sandbox containers, so it would need the
  Docker socket inside a container); keeping the terminals (D67).

## D77. OpenAI as a second triage provider, under a US$1 lifetime cap

- **Date:** 2026-11-27 (merged 2026-11-28)
- **Context:** Jagrat can't provide an Anthropic key but can provide an OpenAI key, with a hard
  rule: at most US$1 of OpenAI spend for the project, ever. Jagrat approved the stack change on
  2026-11-27. Claude stays the default provider, and D4 to D9 still apply to it unchanged.
- **Decision:**
  - **Seam:** the orchestrator and the eval runner call `TriageClient.triage()` (returning the
    existing `TriageCallResult`) and `maxCallCostUsd()`; `anthropicTriageClient` wraps the
    unchanged `callTriage`. `createTriageClient` picks the provider for the CLI, the worker, the
    MCP server and live evals.
  - **OpenAI client:** the official `openai` SDK 7.56.0 (published 2026-11-12), the Responses API
    with the frozen system prompt as `instructions`, the same redacted envelopes as one user
    message, strict structured output from the same verdict schema (`zodTextFormat`), mapped
    reasoning effort, `max_output_tokens` 16,000, `store: false`, no tools, no temperature, and
    `create` rather than `parse` (D36), then codewarden's own zod validation. A refusal part, or
    `incomplete` with reason `content_filter`, is a refusal. `maxRetries: 0`.
  - **Model and prices:** default `gpt-6-luna` (the cheapest current model with structured output;
    `gpt-5-nano` is deprecated), US$0.10 input, 0.01 cached input, 0.50 output per million tokens;
    `gpt-6.1-terra` and `gpt-6.2-sol` also priced; from developers.openai.com pricing on 2026-11-27.
  - **Cap:** `CODEWARDEN_LIFETIME_BUDGET_USD` (default 1 for OpenAI, none for Anthropic). An
    append-only JSONL ledger at `~/.codewarden/spend-ledger.jsonl` (outside every checkout, so all
    worktrees and processes share it; exclusive lock file) records reservations and settlements.
    Each call reserves a worst-case estimate (prompt bytes + 1,024 tokens at the higher input
    rate, plus 16,000 output tokens; about US$0.01 on `gpt-6-luna`) and is sent only if settled
    spend plus open reservations plus the estimate stays within the cap; otherwise
    `LifetimeBudgetExceededError` and the finding is `needs_human`. Usage settles the reservation;
    a 4xx releases it; timeouts and 5xx keep it. A corrupt or locked ledger refuses calls.
  - **Notice:** from 80% spent, and when used up, the first line of the PR review and check-run
    summary says so (GitHub emails the repo owner about the review); the CLI and the MCP result
    carry it too; the worker writes `triage.budget_exhausted` to the audit log once.
  - **Recordings:** OpenAI recording keys hash `{provider: 'openai', request}`, so they never
    collide with Claude's; Claude's keys are byte-identical and the D64 gate is unchanged.
- **Why:** live triage and eval numbers need some model, and a US$1 budget at these prices covers
  roughly a hundred calls while a hard, persistent cap makes overspending impossible by
  construction rather than by watching a dashboard.
- **Alternatives:** a ledger only in Postgres (the CLI, MCP server and evals run without a
  database); summing Postgres and file totals (the worker writes both, so double counting);
  per-checkout ledgers (each worktree would get its own US$1); Chat Completions (the Responses
  API has `store: false` and refusal parts); SDK retries (a retried timeout may be billed twice).
- **Verify with the first live call:** that `gpt-6-luna` accepts the strict schema with nullable
  fields and the mapped effort; whether it reports cache writes; that the ledger matches
  OpenAI's billing.

## D78. The first published eval: the test split, k = 1, a common-subset model comparison

- **Date:** 2026-11-28
- **Decision:**
  - **Labels:** 182 cases labelled by Jagrat with `npm run eval:label` (D72), frozen in commit
    70b42c2 before the published runs: 153 from Juice Shop and NodeGoat, 29 from hand-made diffs
    (11 prompt-injection twins). 59 are in the test split. False positives are 23.5% of the
    pinned apps' labels, short of PLAN 3.3b's 30%: the added NodeGoat dependency findings are all
    real runtime dependencies.
  - **Runs:** live, OpenAI (D77), effort `high`, one run per model (k = 1, not PLAN 8.4's k = 3:
    the US$1 lifetime cap), on the test split only (new `--split test` option of `npm run eval`).
    `gpt-6-luna` triaged all 59 (US$0.0397). `gpt-6.1-terra` triaged 35: the lifetime cap's
    worst-case reservation (about US$0.09 per call at its prices) refused the other 24 before
    any call, so they became `needs-human`.
  - **What is published:** `evals/results/published/2026-11-28/`: both runs' JSON and Markdown,
    and a README with the comparison computed on the 35 cases both models triaged (from each
    run's per-case `results`), because terra's own report counts its 24 refused cases against
    it. Luna's full 59-case run is the headline; the two-model table is the common subset.
  - **How it's presented:** the README states the sizes, split, date, model IDs, effort, k = 1, that
    the differences are within noise, that secrets are never dismissable by design (so their
    precision is the real share of detected secrets), and the class-balance shortfall.
  - **Earlier runs the same day** (all 128 labels, and two test-split runs while labelling was
    still going on) are not published: their case sets differ.
- **Why:** honest numbers on a frozen, held-out set, traceable to raw files, within the budget
  Jagrat set. Publishing terra's own 59-case score would have measured the cap, not the model.
- **Also:** `npm run eval` reports round latency to whole milliseconds. The live runs' recordings
  (`evals/recordings/`, 200 files, D61) are committed so the published runs replay offline for
  free. gitleaks' `generic-api-key` rule flags each file's `key` field: it is the SHA-256 of the
  canonical request (D61), not a secret; the harness recordings (D64) have the same field.
- **Next:** with more budget or an Anthropic key, k = 3 runs, Claude models, effort levels and a
  prompt variant (PLAN 3.9, 8.4); more false-positive labels to reach the 30% balance.

## D79. Longer heartbeat timeouts and a third scan attempt

- **Date:** 2026-11-28
- **Decision:** the checkout, scan and triage activities' `heartbeatTimeout` goes from 1 to 3
  minutes (they still heartbeat every 10 s), and the scan activity gets 3 attempts instead of 2.
- **Why:** on 2026-11-28, reviews of meetai #11 and ai-saas-platform #13 failed while parallel
  builds loaded the trial PC: heartbeats arrived later than a minute, and the scan used up its two
  attempts. Reopening the PR restarted them (a failed workflow's ID may run again, D50), but an
  unattended trial shouldn't need that. Three minutes still notices a dead worker quickly, and a
  scan has a 70-minute start-to-close limit regardless.
- **Alternatives:** more frequent heartbeats (they were late because the process was starved,
  so sending more wouldn't help); no heartbeat timeout (a dead worker would hold a review until
  the start-to-close limit).

## D80. Hosted mode: the Vercel receiver dispatches one GitHub Actions run per review

- **Date:** 2026-11-28 (approved by Jagrat the same day: "independent of my PC", free, no card)
- **Context:** reviews stop whenever Jagrat's PC is off. The free hosts that need no card are
  Vercel (the receiver), GitHub Actions in the private codewarden repository, and Neon.
- **Decision:**
  - **Switch:** `CODEWARDEN_REVIEW_BACKEND=temporal|actions` (default `temporal`, so the PC trial
    is unchanged). With `actions`, the receiver keeps its path (verify the raw body, dedupe, hourly
    limit, audit) and, instead of starting Temporal, dispatches `.github/workflows/review.yml` on
    `main` with a fine-grained PAT (`CODEWARDEN_DISPATCH_TOKEN`: Actions read and write on the
    codewarden repository only, no expiry; `CODEWARDEN_DISPATCH_REPO`). A 204 is `started`; one
    retry covers a 5xx; any other failure is `ActionsDispatchError` (status only) and the delivery
    is released. The App's permissions don't change.
  - **Inputs:** 10 string inputs (the `workflow_dispatch` limit), validated on both sides with
    `ReviewDispatchInputsSchema`, and passed to the shell only through `env:`.
  - **Runner:** `npm run review:once` runs the workflow's activities in order without Temporal,
    with the same attempt counts, the Docker sandbox required, and the same idempotency: a commit
    whose check run by this App completed without "Review failed" is skipped. The workflow's
    concurrency group (repo, PR, head SHA) serialises duplicates.
  - **Image:** a separate CI job, `publish-sandbox-image`, pushes
    `ghcr.io/<owner>/codewarden-scanners` (SHA and `main`) on pushes to `main` only, so
    pull-request code never holds `packages: write`. `review.yml` pulls `:main` or builds it.
  - **Spend:** on a runner the lifetime cap (D77) uses an append-only Postgres ledger
    (`triage_spend`, migration 0003, reservations under an advisory lock). It refuses paid calls
    until `npm run ledger:import-file` seeds it from the PC's file ledger, so the US$1 cap
    continues from what the PC spent. The PC worker keeps the file ledger.
  - **Secrets:** repo secrets `CODEWARDEN_APP_ID`, `CODEWARDEN_APP_PRIVATE_KEY`, `DATABASE_URL`
    (GitHub refuses names starting with `GITHUB_`), optional `CODEWARDEN_OPENAI_API_KEY` with the
    repo variable `CODEWARDEN_TRIAGE_PROVIDER`; Vercel production variables for the App, the
    webhook secret, Neon and the dispatch token.
  - **Not covered yet:** feedback replies and the reaction poll stay on Temporal; in actions
    mode the receiver answers replies 503 and releases them.
- **Why:** reviews keep working with the PC off, on free services, with the same isolation,
  idempotency and cost cap. Rollback is one webhook-URL change back to smee plus
  `npm run trial:run`.
- **Alternatives:** a container host with Temporal Cloud (sign-ups or a card); webhooks straight
  into Actions via `repository_dispatch` from the App (a new App permission); pushing the image
  from the `sandbox` job (pull-request code would hold `packages: write`); the Postgres ledger
  whenever `DATABASE_URL` is set (it would reset the PC worker's cap on the unseeded compose DB).
- **Verify on the first hosted run:** GHCR pull access for `review.yml`, the run time per review,
  Neon from a Vercel function through the pooler.

## D81. The memory-limit test proves the limit with a control run, not Docker's OOMKilled flag

- **Date:** 2026-11-28
- **Decision:** `sandbox-isolation.test.ts` runs the same 512 MB allocation twice: under a 128 MB
  limit it must be killed (exit 137, no output); under 1 GB it must finish and print the length.
  Docker's `State.OOMKilled` is no longer asserted.
- **Why:** on GitHub's runners (cgroup v2) the flag stayed `false` after a kernel OOM kill, even
  when polled for 10 s (CI on 2026-11-26 and 2026-11-28); the 11-28 failure also skipped the new
  image-publishing job. The control run proves the property the test is about, that the memory
  limit and nothing else stopped the process, on any host.

## D82. The lifetime triage budget rises from US$1 to US$2

- **Date:** 2026-11-28
- **Decision:** Jagrat raised the project's lifetime OpenAI triage cap (D77) to US$2. It is set as
  `CODEWARDEN_LIFETIME_BUDGET_USD=2` in the PC's `.env` and as the repo variable of the same name
  for hosted reviews; `review.yml` passes it with a fallback of 1 (an unset variable must never
  mean a cap of 0). The default for OpenAI in code stays US$1, and the review notice states the
  configured cap.
- **Two ledgers:** the PC's file ledger and Neon's ledger (D80) each count their own spend, and
  Neon was seeded from the file once. After paid runs on the PC, `npm run ledger:import-file`
  (with Neon's `DATABASE_URL`) copies the new entries, so hosted reviews see the combined spend.
  Paid PC runs and hosted reviews should not overlap near the cap.
- **Why:** the first evals (D78) and the trial's live triage used about US$0.67; the extra dollar
  pays for k = 3 runs, a full second-model run and effort variants (PLAN 3.9, 8.4), and leaves
  room for live triage on real PRs.

## D83. Hosted reviewer feedback: `feedback.yml` per reply and a 6-hourly `reactions.yml`

- **Date:** 2026-11-28 (Jagrat asked for everything to run without the PC)
- **Context:** D80 left M7's feedback on Temporal: in actions mode the receiver answered
  `/codewarden fp|tp` replies with 503, and the reaction poll (a Temporal cron) didn't run.
- **Decision:**
  - **Replies:** in actions mode the receiver keeps its path (verify, dedupe, audit
    `feedback.requested`) and dispatches `.github/workflows/feedback.yml` with the same token,
    through the dispatcher it shares with `review.yml` (`createWorkflowDispatcher`). Ten string
    inputs (the user as `<id>:<login>`), validated on both sides by
    `FeedbackDispatchInputsSchema`. `npm run feedback:once` runs the unchanged `recordFeedback`
    activity (the parent must be the App's finding comment; the user needs write, maintain or
    admin access; then store, react, audit) against Neon with the workflow's retry policy.
  - **Pre-filter:** the receiver forwards a reply only when GitHub's `comment.author_association`
    is `OWNER`, `MEMBER` or `COLLABORATOR` (a missing field is refused). In hosted mode every
    forwarded reply costs a runner minute, and on a public repository such as meetai anyone can
    comment; the worker's permission check stays the real gate.
  - **Reactions:** `.github/workflows/reactions.yml` runs `npm run reactions:once` (the unchanged
    poll, once) every 6 hours (`17 */6 * * *`) and on demand. The worker, with
    `CODEWARDEN_REVIEW_BACKEND=actions`, neither starts nor runs the Temporal cron.
  - **Workflows:** contents read only, the same pinned action SHAs as `review.yml`, inputs only
    through `env:` (a test checks every `inputs` expression), no Docker, per-reply and single
    concurrency groups, timeouts of 10 and 20 minutes. Shared runner code is in `one-shot.ts`.
- **Why:** the same activities, checks and idempotent keys as the Temporal path, on free
  services, with no new secret, variable or App permission.
- **Costs:** GitHub bills each job as at least a minute, so the poll costs about 120 minutes a
  month (6-hourly instead of hourly: about 720) of the private repository's included Actions
  usage; each forwarded reply about a minute. The redacted reason is visible as a run input to
  readers of the codewarden repository.
- **Alternatives:** one JSON input (the run name and concurrency group would need `fromJSON`); a
  Vercel cron (Hobby allows daily only); Temporal Cloud (a sign-up); polling inside each review
  run (reactions arrive after the review).
- **Verify:** a live reply and a scheduled poll on the hosted path.

## D84. k = 3, effort levels and a full second-model run on the test split

- **Date:** 2026-11-28
- **Decision:** with the cap at US$2 (D82), the frozen 59-case test split got: two more
  `gpt-6-luna` runs at high effort (k = 3), luna at medium and low effort, and `gpt-6.1-terra` on
  all 59 (the D78 run had 24 of its calls refused by the old cap). All are published in
  `evals/results/published/2026-11-28/` with a per-run table; the README shows the summary.
- **Results:** luna's true/false-positive verdicts were identical across the three runs and the
  three effort levels (F1 90.5%); severity and fix acceptability varied between runs. Low effort
  cost about 40% of high and halved latency. Terra scored F1 88.2%, missed two more of the 44
  real findings, followed one of the three injected comments, and cost about eight times as much.
- **Not done:** a prompt variant (PLAN 3.9) and Claude models (no Anthropic key).
- **Recordings:** `evals/recordings/` keeps the latest response per request, so the repeated
  luna runs overwrite one another; each run's own JSON in the published folder is its record.
- **Ledgers:** the runs' spend was copied into Neon with `npm run ledger:import-file` (D82):
  US$1.19 committed of US$2, including four open reservations left by a run that crashed on a
  Windows file lock (they count at their worst-case estimate).
- **Why:** variance (k = 3) and cost/effort trade-offs were PLAN 8.4 and 3.9's open items, and
  the raised cap paid for them while leaving about US$0.8 for live triage.

## D85. Pull requests from forks are scanned only; every install path says to bring your own key

- **Date:** 2026-11-28
- **Context:** the App reviews `meetai`, a public repository. Anyone can open a PR there from a
  fork, and each review's triage was paid from the installation owner's API key (OpenAI, under
  the lifetime cap, D77, D82). Jagrat asked that only Jagrat's own PRs use the key, and that
  people who use codewarden be told to use their own keys.
- **Decision:** the triage activity returns `skipped` with reason `fork` when
  `request.fromFork` is set, before it looks at credentials or budgets: no model call and no
  ledger reservation. The review says "pull requests from forks are scanned only, without
  triage", and the findings are posted as unreviewed scanner output, like the no-key case. The
  README, docs/INSTALL.md, docs/MCP.md and `.env.example` say that codewarden ships with no key,
  that calls are billed to the key set, and that the maintainer's hosted App is private.
- **Alternatives:** gating on the PR author's `author_association` (as D83 does for replies)
  would also cover a collaborator's fork, but needs a new field through the dispatch inputs,
  `review.yml` and the Temporal request; `fromFork` is already carried end to end. Turning
  triage off for public repositories would also stop it on Jagrat's own PRs there. A setting to
  allow fork triage can be added when a deployment wants it.
- **Consequences:** a collaborator who opens a PR from a fork gets a scan-only review too (they
  can push a branch instead). The scan itself still runs for forks: it costs runner minutes, not
  API spend, and the hourly review limit (`CODEWARDEN_REVIEWS_PER_HOUR`) bounds it.

## D86. The trial closes on 2026-11-30 with its final counts

- **Date:** 2026-11-30
- **Context:** task 8.3 ran the trial until 12-01 (D35, D73). The last trial PRs were opened on
  11-28; nothing was open on the trial repositories after that, and Jagrat asked on 11-30 to
  finish the work.
- **Decision:** the counts are final as of 11-30, taken from GitHub's check runs with a script
  that prints names, numbers and costs only: 24 PRs and 25 reviews on `meetai` and
  `ai-saas-platform`. The 20 genuine changes had no findings and were merged. The 4 planted
  issues were each found where planted (37 findings, 34 of them axios advisories), and those
  PRs were closed. Every trial review ran on the PC with triage off, so the trial measured no
  triage verdicts and cost no API spend. Reviews took a median 12.6 minutes on 11-28; on 11-27 a
  burst of 13 PRs queued for up to about 6 hours (D74).
- **Feedback:** no `/codewarden` replies came in during the trial. On 11-30 one `tp` reply on
  codewarden-e2e PR #1 went through the hosted path (receiver 202, `feedback.yml` green, a
  `finding_feedback` row, an acknowledgement); it is real feedback on a real SQL injection
  finding, not a placeholder.
- **Stated limits:** the PRs were written by Claude Code, not other people, so the trial shows
  the pipeline on real repositories, not a detection rate; the README, CHANGELOG and blog say so.
  The App stays installed and reviewing after the trial.

## D87. codewarden and ai-saas-platform become public

- **Date:** 2026-11-30
- **Context:** Jagrat asked for every personal project on the portfolio to link its live URL and
  its GitHub repository. codewarden and ai-saas-platform (Infini) were private, so their links
  would show visitors a 404. Hard rule 4 kept codewarden private until Jagrat said otherwise.
- **Decision:** with Jagrat's go-ahead, both repositories are public. Before the switch, gitleaks
  scanned each full history, including every pull request ref: codewarden had no real secret
  (the matches are the eval recordings' request hashes and one test key labelled as fake), and
  ai-saas-platform had one, the fake `CRON_API_KEY` planted in closed trial PR #7. The commit
  email is the one already public in Jagrat's other public repositories. Private vulnerability
  reporting is turned on for codewarden (SECURITY.md).
- **Consequences:** the closed planted-issue PRs on ai-saas-platform (#6 to #9) are visible, as
  labelled trial PRs. Standard GitHub-hosted runners are free for public repositories, so the
  Actions quota in docs/GITHUB_APP.md no longer limits hosted reviews. CI runs on fork PRs
  without secrets (the deploy jobs already skip them), and `review.yml`, `feedback.yml` and
  `reactions.yml` start only by dispatch or schedule. GitHub disables scheduled workflows in a
  public repository after 60 days without activity, which would stop `reactions.yml`.

## D88. The receiver's root page becomes the project's page

- **Date:** 2026-12-01
- **Context:** https://codewarden.jagratarora.com showed one line of plain text. Jagrat asked for
  a page that explains the project, how to use it and where to read more, in a modern design.
- **Decision:** `GET /` serves fixed HTML from `apps/github-app/src/landing.ts`: what codewarden
  does, how a review runs, the measured results (D78, D84, D86), the three ways to use it, the
  bring-your-own-key note (D85) and links to the repository, docs, release, results, blog and
  `/healthz`. No script, no external file and no `style` attribute; the response's
  Content-Security-Policy is `default-src 'none'` plus the stylesheet's SHA-256 hash and
  `img-src data:` (the favicon), with `frame-ancestors 'none'`. A test recomputes the hash from
  the served page, so an edited stylesheet can't ship with a stale policy. Nothing from the
  request, configuration or environment is written into the page, so the receiver's rule of
  fixed responses (no values, no request content) still holds.
- **Alternatives:** a separate static site would need another deployment; a page on the
  portfolio already exists (the blog post) but doesn't answer at the App's own domain.
