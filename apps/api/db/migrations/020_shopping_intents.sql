CREATE TABLE shopping_intents (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  create_operation_id text NOT NULL REFERENCES operation_intents(id),
  product_id text NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  origin_kind text NOT NULL CHECK (origin_kind IN ('explicit_user','recipe','minimum_stock','depletion_event')),
  origin_json jsonb NOT NULL,
  quantity numeric CHECK (quantity IS NULL OR quantity > 0),
  unit text CHECK (unit IS NULL OR unit IN ('piece','g','kg','ml','l')),
  quantity_status text NOT NULL CHECK (quantity_status IN ('exact','estimated','incomplete')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','resolved')),
  resolution text CHECK (resolution IS NULL OR resolution IN ('completed','no_longer_needed','dismissed')),
  created_by_member_id text NOT NULL,
  resolved_by_member_id text,
  resolve_operation_id text UNIQUE REFERENCES operation_intents(id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  FOREIGN KEY (household_id, created_by_member_id)
    REFERENCES household_memberships(household_id, member_id),
  FOREIGN KEY (household_id, resolved_by_member_id)
    REFERENCES household_memberships(household_id, member_id),
  CHECK (
    (state='active' AND resolution IS NULL AND resolved_by_member_id IS NULL AND resolve_operation_id IS NULL AND resolved_at IS NULL)
    OR
    (state='resolved' AND resolution IS NOT NULL AND resolved_by_member_id IS NOT NULL AND resolve_operation_id IS NOT NULL AND resolved_at IS NOT NULL)
  )
);

CREATE INDEX shopping_intents_household_state_date
  ON shopping_intents(household_id, state, created_at DESC, id);

CREATE INDEX shopping_intents_household_product_state
  ON shopping_intents(household_id, product_id, state, created_at DESC);

CREATE INDEX shopping_intents_create_operation
  ON shopping_intents(create_operation_id, id);
