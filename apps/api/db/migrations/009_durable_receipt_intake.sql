ALTER TABLE receipt_sources
  ADD COLUMN media_storage_key text,
  ADD COLUMN media_content_type text,
  ADD COLUMN media_size_bytes bigint;

CREATE TABLE receipt_intakes (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  client_intake_id text NOT NULL,
  source_id text NOT NULL UNIQUE REFERENCES receipt_sources(id) ON DELETE RESTRICT,
  draft_id text NOT NULL,
  created_by_member_id text NOT NULL REFERENCES members(id),
  state text NOT NULL CHECK (state IN ('pending','processing','failed','completed')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error text,
  processing_owner text,
  processing_started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE(household_id, client_intake_id),
  UNIQUE(household_id, draft_id)
);

CREATE INDEX receipt_intakes_household_state
  ON receipt_intakes(household_id, state, updated_at DESC);

CREATE TABLE receipt_extraction_attempts (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  intake_id text NOT NULL REFERENCES receipt_intakes(id) ON DELETE CASCADE,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  triggered_by_member_id text NOT NULL REFERENCES members(id),
  state text NOT NULL CHECK (state IN ('processing','failed','completed')),
  provider text,
  provider_model text,
  parser_version text,
  result_json jsonb,
  error_text text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE(intake_id, attempt_number)
);

CREATE INDEX receipt_extraction_attempts_household_intake
  ON receipt_extraction_attempts(household_id, intake_id, attempt_number DESC);
