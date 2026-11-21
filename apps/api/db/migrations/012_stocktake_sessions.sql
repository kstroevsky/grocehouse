CREATE TABLE stocktake_sessions (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  client_session_id text NOT NULL,
  location_scope text,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','applied')),
  created_by_member_id text NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  applied_by_member_id text REFERENCES members(id),
  applied_at timestamptz,
  apply_operation_id text UNIQUE REFERENCES operation_intents(id),
  UNIQUE(household_id, client_session_id)
);

CREATE INDEX stocktake_sessions_household_state
  ON stocktake_sessions(household_id, state, created_at DESC);

CREATE TABLE stocktake_items (
  id text PRIMARY KEY,
  session_id text NOT NULL REFERENCES stocktake_sessions(id) ON DELETE CASCADE,
  lot_id text NOT NULL REFERENCES stock_lots(id),
  product_id text NOT NULL REFERENCES products(id),
  expected_quantity numeric NOT NULL CHECK (expected_quantity >= 0),
  normalized_unit text NOT NULL CHECK (normalized_unit IN ('piece','g','ml')),
  location text,
  state text NOT NULL DEFAULT 'unseen' CHECK (state IN ('unseen','counted','skipped')),
  counted_quantity numeric CHECK (counted_quantity IS NULL OR counted_quantity >= 0),
  reviewed_by_member_id text REFERENCES members(id),
  reviewed_at timestamptz,
  UNIQUE(session_id, lot_id),
  CHECK (
    (state='counted' AND counted_quantity IS NOT NULL)
    OR (state IN ('unseen','skipped') AND counted_quantity IS NULL)
  )
);

CREATE INDEX stocktake_items_session_state
  ON stocktake_items(session_id, state, id);
