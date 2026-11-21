ALTER TABLE shopping_intents
  DROP CONSTRAINT shopping_intents_resolve_operation_id_key;

CREATE INDEX shopping_intents_resolve_operation
  ON shopping_intents(resolve_operation_id)
  WHERE resolve_operation_id IS NOT NULL;

CREATE UNIQUE INDEX shopping_intents_one_active_minimum_stock_per_product
  ON shopping_intents(household_id, product_id)
  WHERE origin_kind='minimum_stock' AND state='active';

CREATE TABLE shopping_minimum_rules (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  minimum_quantity numeric NOT NULL CHECK (minimum_quantity > 0),
  unit text NOT NULL CHECK (unit IN ('piece','g','kg','ml','l')),
  target_quantity numeric CHECK (target_quantity IS NULL OR target_quantity > 0),
  created_by_member_id text NOT NULL,
  updated_by_member_id text NOT NULL,
  updated_operation_id text NOT NULL REFERENCES operation_intents(id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (household_id, product_id),
  FOREIGN KEY (household_id, created_by_member_id)
    REFERENCES household_memberships(household_id, member_id),
  FOREIGN KEY (household_id, updated_by_member_id)
    REFERENCES household_memberships(household_id, member_id),
  CHECK (target_quantity IS NULL OR target_quantity >= minimum_quantity)
);

CREATE INDEX shopping_minimum_rules_household
  ON shopping_minimum_rules(household_id, updated_at DESC, product_id);
