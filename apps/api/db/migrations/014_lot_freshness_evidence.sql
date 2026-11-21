CREATE TABLE stock_lot_events (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  lot_id text NOT NULL REFERENCES stock_lots(id) ON DELETE CASCADE,
  operation_id text NOT NULL UNIQUE REFERENCES operation_intents(id),
  kind text NOT NULL CHECK (kind IN ('opened','freshness_assessment')),
  occurred_at timestamptz NOT NULL,
  created_by_member_id text NOT NULL REFERENCES members(id),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX stock_lot_events_one_opened
  ON stock_lot_events(household_id, lot_id)
  WHERE kind='opened';

CREATE INDEX stock_lot_events_household_lot_date
  ON stock_lot_events(household_id, lot_id, occurred_at DESC);

CREATE TABLE stock_lot_evidence (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  lot_id text NOT NULL REFERENCES stock_lots(id) ON DELETE CASCADE,
  operation_id text NOT NULL UNIQUE REFERENCES operation_intents(id),
  kind text NOT NULL CHECK (kind='printed_expiry'),
  source_kind text NOT NULL,
  value_json jsonb NOT NULL,
  observed_at timestamptz NOT NULL,
  recorded_by_member_id text NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX stock_lot_evidence_one_printed_expiry
  ON stock_lot_evidence(household_id, lot_id)
  WHERE kind='printed_expiry';

CREATE INDEX stock_lot_evidence_household_lot
  ON stock_lot_evidence(household_id, lot_id, created_at DESC);
