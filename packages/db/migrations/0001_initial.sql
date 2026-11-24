-- codewarden 0001: the initial schema (ARCHITECTURE §4.3, D49).
-- Applied once by `migrate()` inside a transaction; never edit after it has been applied anywhere
-- (the migrator stores a checksum and refuses a changed file). Source code is never stored here:
-- findings keep locations and short, redacted text at most.

CREATE TABLE installations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  github_installation_id bigint NOT NULL UNIQUE,
  account_login text NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('User', 'Organization')),
  suspended_at timestamptz,
  -- NULL means the configured default (task 4.8).
  daily_budget_usd numeric(10, 4) CHECK (daily_budget_usd >= 0),
  reviews_per_hour integer CHECK (reviews_per_hour >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE repositories (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  installation_id bigint NOT NULL REFERENCES installations (id) ON DELETE CASCADE,
  github_repo_id bigint NOT NULL UNIQUE,
  full_name text NOT NULL,
  private boolean NOT NULL,
  enabled boolean NOT NULL DEFAULT true
);
CREATE INDEX repositories_installation_id_idx ON repositories (installation_id);

CREATE TABLE reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id bigint NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
  pr_number integer NOT NULL CHECK (pr_number > 0),
  head_sha text NOT NULL,
  base_sha text NOT NULL,
  workflow_id text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  check_run_id bigint,
  triage_model text,
  effort text,
  prompt_version text,
  tokens_in bigint NOT NULL DEFAULT 0,
  tokens_out bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  cost_usd numeric(12, 6) NOT NULL DEFAULT 0,
  latency_ms integer,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX reviews_repository_pr_idx ON reviews (repository_id, pr_number);

CREATE TABLE findings (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  review_id bigint NOT NULL REFERENCES reviews (id) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  tool text NOT NULL,
  rule_id text NOT NULL,
  path text NOT NULL,
  start_line integer NOT NULL,
  end_line integer NOT NULL,
  scanner_severity text NOT NULL,
  verdict text,
  severity text,
  exploitability text,
  confidence text,
  reasoning text,
  fix_patch text,
  comment_id bigint,
  model text,
  cost_usd numeric(12, 6) NOT NULL DEFAULT 0,
  UNIQUE (review_id, fingerprint)
);

CREATE TABLE feedback (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  finding_id bigint NOT NULL REFERENCES findings (id) ON DELETE CASCADE,
  github_user_id bigint NOT NULL,
  signal text NOT NULL CHECK (signal IN ('up', 'down', 'fp', 'tp')),
  note text,
  source text NOT NULL CHECK (source IN ('reaction', 'reply')),
  created_at timestamptz NOT NULL DEFAULT now(),
  exported_at timestamptz
);
CREATE INDEX feedback_finding_id_idx ON feedback (finding_id);

CREATE TABLE usage_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  installation_id bigint NOT NULL REFERENCES installations (id) ON DELETE CASCADE,
  review_id bigint REFERENCES reviews (id) ON DELETE SET NULL,
  model text NOT NULL,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  cost_usd numeric(12, 6) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Daily budgets sum an installation's spend since a point in time (task 4.8).
CREATE INDEX usage_ledger_installation_created_idx ON usage_ledger (installation_id, created_at);

-- Webhook delivery dedupe on X-GitHub-Delivery (D47).
CREATE TABLE webhook_deliveries (
  delivery_id text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_deliveries_received_at_idx ON webhook_deliveries (received_at);

-- Append-only: no foreign keys, so rows outlive what they describe. installation_id is GitHub's
-- installation ID, not installations.id. details holds IDs, counts and labels only.
CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  installation_id bigint,
  action text NOT NULL,
  target text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id text
);
CREATE INDEX audit_log_at_idx ON audit_log (at);

-- Rows can't be changed or removed by anyone, the owner included, short of dropping the triggers.
CREATE FUNCTION codewarden_audit_log_is_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER audit_log_no_update_or_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION codewarden_audit_log_is_append_only();
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION codewarden_audit_log_is_append_only();

-- The application's privileges, as a NOLOGIN group role. A login role for the receiver and the
-- worker is granted membership (`GRANT codewarden_app TO <login>`); migrations run as the owner.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'codewarden_app') THEN
    CREATE ROLE codewarden_app NOLOGIN;
  END IF;
END;
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  installations, repositories, reviews, findings, feedback, usage_ledger, webhook_deliveries
  TO codewarden_app;
GRANT SELECT, INSERT ON audit_log TO codewarden_app;
