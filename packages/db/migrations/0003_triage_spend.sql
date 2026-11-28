-- codewarden 0003: the lifetime spend ledger in Postgres (D77, for the hosted mode).
-- The same entries as the JSON Lines ledger file (reserve, settle, release, exhausted), so a
-- fresh GitHub Actions runner can't restart the lifetime cap at zero. A `seed` row marks that the
-- file ledger was imported (`npm run ledger:import-file`); until one exists the ledger refuses
-- paid calls. Amounts are double precision, the JSON file's own IEEE doubles, so an import
-- reproduces the file's totals exactly. IDs, models, token counts and amounts only: never
-- prompts, code or output.
CREATE TABLE triage_spend (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('seed', 'reserve', 'settle', 'release', 'exhausted')),
  -- The reservation's UUID (reserve, settle, release); NULL for seed and exhausted rows.
  entry_id uuid,
  at timestamptz NOT NULL,
  provider text CHECK (provider IN ('anthropic', 'openai')),
  source text CHECK (source IN ('cli', 'worker', 'mcp', 'eval')),
  model text CHECK (char_length(model) BETWEEN 1 AND 100),
  usd double precision CHECK (usd >= 0 AND usd <= 1000000),
  input_tokens bigint CHECK (input_tokens >= 0),
  cache_read_tokens bigint CHECK (cache_read_tokens >= 0),
  cache_write_tokens bigint CHECK (cache_write_tokens >= 0),
  output_tokens bigint CHECK (output_tokens >= 0),
  limit_usd double precision CHECK (limit_usd >= 0 AND limit_usd <= 1000000),
  origin text NOT NULL CHECK (origin IN ('postgres', 'file-import')),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  -- One row per entry ID and kind, so importing the file again inserts nothing twice
  -- (NULL entry IDs never conflict).
  UNIQUE (kind, entry_id),
  -- Each kind carries exactly the fields its file entry has.
  CHECK (
    (kind = 'seed' AND entry_id IS NULL AND provider IS NULL AND source IS NULL
      AND model IS NULL AND usd IS NULL AND limit_usd IS NULL)
    OR (kind = 'reserve' AND entry_id IS NOT NULL AND provider IS NOT NULL
      AND source IS NOT NULL AND model IS NOT NULL AND usd IS NOT NULL)
    OR (kind = 'settle' AND entry_id IS NOT NULL AND model IS NOT NULL AND usd IS NOT NULL
      AND input_tokens IS NOT NULL AND cache_read_tokens IS NOT NULL
      AND cache_write_tokens IS NOT NULL AND output_tokens IS NOT NULL)
    OR (kind = 'release' AND entry_id IS NOT NULL)
    OR (kind = 'exhausted' AND entry_id IS NULL AND provider IS NOT NULL
      AND source IS NOT NULL AND limit_usd IS NOT NULL)
  )
);

-- Append-only like audit_log: spend can't be rewritten or forgotten, the owner included.
CREATE FUNCTION codewarden_triage_spend_is_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'triage_spend is append-only' USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER triage_spend_no_update_or_delete
  BEFORE UPDATE OR DELETE ON triage_spend
  FOR EACH ROW EXECUTE FUNCTION codewarden_triage_spend_is_append_only();
CREATE TRIGGER triage_spend_no_truncate
  BEFORE TRUNCATE ON triage_spend
  FOR EACH STATEMENT EXECUTE FUNCTION codewarden_triage_spend_is_append_only();

GRANT SELECT, INSERT ON triage_spend TO codewarden_app;
