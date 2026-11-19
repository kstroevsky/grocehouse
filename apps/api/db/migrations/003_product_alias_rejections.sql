CREATE TABLE product_alias_rejections (
  id text PRIMARY KEY,
  household_scope text NOT NULL DEFAULT 'default',
  store_name text NOT NULL,
  normalized_store_name text NOT NULL,
  raw_label text NOT NULL,
  normalized_label text NOT NULL,
  product_id text NOT NULL REFERENCES products(id),
  rejected_at timestamptz NOT NULL,
  package_signature text NOT NULL DEFAULT '',
  package_quantity numeric,
  package_unit text,
  source_draft_id text REFERENCES receipt_drafts(id),
  source_line_id text REFERENCES receipt_line_candidates(id),
  UNIQUE(household_scope, normalized_store_name, normalized_label, package_signature, product_id)
);

CREATE INDEX product_alias_rejections_lookup
  ON product_alias_rejections(household_scope, normalized_store_name, normalized_label, package_signature);
