ALTER TABLE shopping_intents
  ADD COLUMN source_movement_id text REFERENCES stock_movements(id);

ALTER TABLE shopping_intents
  ADD CONSTRAINT shopping_intents_depletion_source
  CHECK ((origin_kind='depletion_event') = (source_movement_id IS NOT NULL));

CREATE UNIQUE INDEX shopping_intents_one_per_depletion_movement
  ON shopping_intents(household_id, source_movement_id)
  WHERE source_movement_id IS NOT NULL;
