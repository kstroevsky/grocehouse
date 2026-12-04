ALTER TABLE enrichment_fields
  ADD COLUMN household_id text REFERENCES households(id) ON DELETE CASCADE;

CREATE INDEX enrichment_fields_household_override
  ON enrichment_fields(household_id, product_id, field_name)
  WHERE user_override=true;
