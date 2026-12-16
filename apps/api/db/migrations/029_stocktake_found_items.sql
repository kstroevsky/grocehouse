-- Explicitly reviewed items missing from the starting stocktake snapshot.
-- These drafts do not affect inventory until the stocktake is applied.
CREATE TABLE stocktake_found_items (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id),
  session_id text NOT NULL REFERENCES stocktake_sessions(id) ON DELETE CASCADE,
  client_item_id text NOT NULL,
  source_proposal_id text NOT NULL,
  display_name text NOT NULL,
  product_id text REFERENCES products(id),
  counted_quantity numeric NOT NULL CHECK (counted_quantity > 0),
  normalized_unit text NOT NULL CHECK (normalized_unit IN ('piece','g','ml')),
  location text,
  evidence_observation_ids jsonb NOT NULL,
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, client_item_id)
);

CREATE INDEX stocktake_found_items_session ON stocktake_found_items(session_id, removed_at);
CREATE UNIQUE INDEX stocktake_found_items_active_proposal
  ON stocktake_found_items(session_id, source_proposal_id) WHERE removed_at IS NULL;
