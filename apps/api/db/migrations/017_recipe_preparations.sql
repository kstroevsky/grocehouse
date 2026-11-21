CREATE TABLE recipe_preparations (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  operation_id text NOT NULL UNIQUE REFERENCES operation_intents(id),
  recipe_id text NOT NULL,
  recipe_version integer NOT NULL,
  servings double precision NOT NULL CHECK (servings > 0),
  status text NOT NULL CHECK (status IN ('exact','estimated','incomplete')),
  overrides_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  output_product_id text NOT NULL REFERENCES products(id),
  output_lot_id text NOT NULL UNIQUE REFERENCES stock_lots(id),
  output_movement_id text NOT NULL UNIQUE REFERENCES stock_movements(id),
  output_quantity numeric NOT NULL CHECK (output_quantity > 0),
  output_unit text NOT NULL CHECK (output_unit IN ('piece','g','ml')),
  prepared_at timestamptz NOT NULL,
  prepared_by_member_id text NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (household_id, recipe_id, recipe_version)
    REFERENCES recipe_versions(household_id, id, version)
);

CREATE TABLE recipe_preparation_inputs (
  preparation_id text NOT NULL REFERENCES recipe_preparations(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  ingredient_path jsonb NOT NULL,
  lot_id text NOT NULL REFERENCES stock_lots(id),
  movement_id text NOT NULL UNIQUE REFERENCES stock_movements(id),
  expected_remaining numeric NOT NULL CHECK (expected_remaining >= 0),
  quantity numeric NOT NULL CHECK (quantity > 0),
  unit text NOT NULL CHECK (unit IN ('piece','g','ml')),
  converted_quantity double precision NOT NULL CHECK (converted_quantity > 0),
  converted_unit text NOT NULL CHECK (converted_unit IN ('piece','g','kg','ml','l')),
  conversion_status text NOT NULL CHECK (conversion_status IN ('exact','estimated')),
  conversion_path jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (preparation_id, position)
);

CREATE INDEX recipe_preparations_household_date
  ON recipe_preparations(household_id, prepared_at DESC, id);

CREATE INDEX recipe_preparation_inputs_lot
  ON recipe_preparation_inputs(lot_id, preparation_id);
