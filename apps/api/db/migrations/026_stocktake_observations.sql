CREATE TABLE stocktake_observations (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  session_id text NOT NULL REFERENCES stocktake_sessions(id) ON DELETE CASCADE,
  client_observation_id text NOT NULL,
  view_type text NOT NULL CHECK (view_type IN ('overview','perspective','package','barcode','label')),
  media_storage_key text NOT NULL,
  original_name text NOT NULL,
  content_type text NOT NULL CHECK (content_type IN ('image/png','image/jpeg')),
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  captured_at timestamptz,
  created_by_member_id text NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(session_id, client_observation_id)
);

CREATE INDEX stocktake_observations_session_created
  ON stocktake_observations(session_id, created_at, id);

CREATE INDEX stocktake_observations_household
  ON stocktake_observations(household_id, created_at DESC);
