-- Reviewer feedback on codewarden's PR comments (task 7.1, M7). `feedback` from 0001 points at
-- rows of `findings`, which the worker doesn't write; this table keys feedback on the finding ID
-- in the comment's hidden marker instead, with the repository, PR and commit it was posted on.
-- Only IDs and fixed labels are stored, plus the reason after secret redaction: never the
-- comment body or the replying user's login. `github_comment_id` is the reply's comment ID for
-- source `reply`, and the reaction's ID for source `reaction` (task 7.2).
CREATE TABLE finding_feedback (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  finding_key text NOT NULL CHECK (finding_key ~ '^[0-9a-f]{32}$'),
  github_repo_id bigint NOT NULL,
  repo_full_name text NOT NULL,
  pr_number integer NOT NULL CHECK (pr_number > 0),
  commit_sha text NOT NULL CHECK (commit_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  github_user_id bigint NOT NULL,
  signal text NOT NULL CHECK (signal IN ('fp', 'tp', 'up', 'down')),
  reason text CHECK (char_length(reason) <= 500),
  source text NOT NULL CHECK (source IN ('reply', 'reaction')),
  github_comment_id bigint NOT NULL,
  tool text,
  rule_id text,
  triage_model text,
  created_at timestamptz NOT NULL DEFAULT now(),
  exported_at timestamptz,
  UNIQUE (source, github_comment_id)
);
CREATE INDEX finding_feedback_unexported_idx ON finding_feedback (created_at)
  WHERE exported_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON finding_feedback TO codewarden_app;
