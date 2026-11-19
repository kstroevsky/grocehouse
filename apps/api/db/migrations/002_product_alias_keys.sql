ALTER TABLE product_aliases
  ADD COLUMN normalized_store_name text,
  ADD COLUMN normalized_label text,
  ADD COLUMN package_signature text NOT NULL DEFAULT '',
  ADD COLUMN package_quantity numeric,
  ADD COLUMN package_unit text;

CREATE UNIQUE INDEX product_aliases_scope_key_unique
  ON product_aliases(household_scope, normalized_store_name, normalized_label, package_signature)
  WHERE normalized_store_name IS NOT NULL AND normalized_label IS NOT NULL;
