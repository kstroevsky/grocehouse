CREATE TABLE households (
  id text PRIMARY KEY,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE members (
  id text PRIMARY KEY,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE household_memberships (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  member_id text NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (household_id, member_id)
);

INSERT INTO households(id, display_name)
VALUES('household:legacy', 'Legacy household');

INSERT INTO members(id, display_name)
VALUES('member:legacy', 'Legacy member');

INSERT INTO household_memberships(household_id, member_id)
VALUES('household:legacy', 'member:legacy');

ALTER TABLE receipt_sources
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

ALTER TABLE receipt_drafts
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

ALTER TABLE products
  ADD COLUMN owner_household_id text REFERENCES households(id);

UPDATE products
   SET owner_household_id='household:legacy'
 WHERE id LIKE 'product:%'
    OR id LIKE 'generic:%'
    OR id LIKE 'ocr:%'
    OR id LIKE 'fixture:%';

CREATE INDEX products_owner_household ON products(owner_household_id);

ALTER TABLE operation_intents
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id),
  ADD COLUMN client_operation_id text;

UPDATE operation_intents
   SET client_operation_id=id
 WHERE client_operation_id IS NULL;

CREATE UNIQUE INDEX operation_intents_household_client_unique
  ON operation_intents(household_id, client_operation_id)
  WHERE client_operation_id IS NOT NULL;

ALTER TABLE purchases
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

ALTER TABLE price_observations
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

ALTER TABLE stock_lots
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

ALTER TABLE stock_movements
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

ALTER TABLE matching_session_metrics
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

ALTER TABLE receipt_import_identities
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

ALTER TABLE product_aliases
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

UPDATE product_aliases
   SET household_scope='household:legacy', household_id='household:legacy';

CREATE INDEX product_aliases_household_lookup
  ON product_aliases(household_id, normalized_store_name, normalized_label, package_signature);

ALTER TABLE product_alias_rejections
  ADD COLUMN household_id text NOT NULL DEFAULT 'household:legacy' REFERENCES households(id);

UPDATE product_alias_rejections
   SET household_scope='household:legacy', household_id='household:legacy';

CREATE INDEX product_alias_rejections_household_lookup
  ON product_alias_rejections(household_id, normalized_store_name, normalized_label, package_signature);

CREATE INDEX receipt_drafts_household_id ON receipt_drafts(household_id, id);
CREATE INDEX purchases_household_date ON purchases(household_id, purchased_at DESC);
CREATE INDEX stock_lots_household_product ON stock_lots(household_id, product_id);
CREATE INDEX stock_movements_household_date ON stock_movements(household_id, occurred_at DESC);
CREATE INDEX price_observations_household_date ON price_observations(household_id, observed_at DESC);
CREATE INDEX matching_session_metrics_household ON matching_session_metrics(household_id, created_at DESC);
CREATE INDEX receipt_import_identities_household_source ON receipt_import_identities(household_id, source_sha256);
