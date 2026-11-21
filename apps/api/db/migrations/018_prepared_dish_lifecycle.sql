CREATE TABLE recipe_meals (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  operation_id text NOT NULL UNIQUE REFERENCES operation_intents(id),
  preparation_id text NOT NULL REFERENCES recipe_preparations(id) ON DELETE RESTRICT,
  lot_id text NOT NULL REFERENCES stock_lots(id),
  movement_id text NOT NULL UNIQUE REFERENCES stock_movements(id),
  quantity numeric NOT NULL CHECK (quantity > 0),
  unit text NOT NULL CHECK (unit IN ('piece','g','ml')),
  eaten_at timestamptz NOT NULL,
  member_id text NOT NULL,
  recorded_by_member_id text NOT NULL,
  reversal_movement_id text UNIQUE REFERENCES stock_movements(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (household_id, member_id)
    REFERENCES household_memberships(household_id, member_id),
  FOREIGN KEY (household_id, recorded_by_member_id)
    REFERENCES household_memberships(household_id, member_id)
);

CREATE TABLE recipe_preparation_closures (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  operation_id text NOT NULL UNIQUE REFERENCES operation_intents(id),
  preparation_id text NOT NULL REFERENCES recipe_preparations(id) ON DELETE RESTRICT,
  lot_id text NOT NULL REFERENCES stock_lots(id),
  movement_id text NOT NULL UNIQUE REFERENCES stock_movements(id),
  discarded_quantity numeric NOT NULL CHECK (discarded_quantity > 0),
  unit text NOT NULL CHECK (unit IN ('piece','g','ml')),
  closed_at timestamptz NOT NULL,
  closed_by_member_id text NOT NULL,
  reversal_movement_id text UNIQUE REFERENCES stock_movements(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (household_id, closed_by_member_id)
    REFERENCES household_memberships(household_id, member_id)
);

CREATE INDEX recipe_meals_preparation_date
  ON recipe_meals(preparation_id, eaten_at DESC, id);

CREATE INDEX recipe_meals_household_member_date
  ON recipe_meals(household_id, member_id, eaten_at DESC, id);

CREATE INDEX recipe_preparation_closures_preparation_date
  ON recipe_preparation_closures(preparation_id, closed_at DESC, id);
