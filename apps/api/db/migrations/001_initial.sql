CREATE TABLE receipt_sources (
  id text PRIMARY KEY,
  kind text NOT NULL,
  original_name text NOT NULL,
  sha256 text NOT NULL,
  retention_state text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL
);

CREATE TABLE receipt_drafts (
  id text PRIMARY KEY,
  source_id text NOT NULL REFERENCES receipt_sources(id),
  store_name text NOT NULL,
  purchased_at timestamptz NOT NULL,
  currency text NOT NULL CHECK (currency = 'EUR'),
  printed_total_minor integer NOT NULL,
  parser_provider text NOT NULL,
  parser_version text NOT NULL,
  review_revision integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('processing','needs_review','reviewed','confirmed','failed'))
);

CREATE TABLE products (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('packaged','generic')),
  display_name text NOT NULL,
  barcode text,
  current_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX products_barcode_unique ON products(barcode) WHERE barcode IS NOT NULL;

CREATE TABLE receipt_line_candidates (
  id text PRIMARY KEY,
  draft_id text NOT NULL REFERENCES receipt_drafts(id) ON DELETE CASCADE,
  sequence integer NOT NULL,
  raw_text text NOT NULL,
  role text NOT NULL CHECK (role IN ('stock','discount','deposit','bag','tax','tender','total','other')),
  paid_minor integer NOT NULL,
  currency text NOT NULL CHECK (currency='EUR'),
  acquisition_quantity numeric,
  acquisition_unit text,
  package_quantity numeric,
  package_unit text,
  explicit_count numeric,
  product_id text,
  price_basis_json jsonb,
  confidence numeric CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  source_region jsonb,
  UNIQUE(draft_id, sequence)
);

CREATE TABLE operation_intents (
  id text PRIMARY KEY,
  kind text NOT NULL,
  payload_hash text NOT NULL,
  state text NOT NULL CHECK (state IN ('started','committed','failed')),
  result_json jsonb,
  original_event_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE purchases (
  id text PRIMARY KEY,
  operation_id text NOT NULL UNIQUE REFERENCES operation_intents(id),
  receipt_draft_id text NOT NULL UNIQUE REFERENCES receipt_drafts(id),
  store_name text NOT NULL,
  purchased_at timestamptz NOT NULL,
  currency text NOT NULL CHECK (currency='EUR'),
  printed_total_minor integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE purchase_lines (
  id text PRIMARY KEY,
  purchase_id text NOT NULL REFERENCES purchases(id) ON DELETE RESTRICT,
  source_candidate_id text NOT NULL REFERENCES receipt_line_candidates(id),
  sequence integer NOT NULL,
  raw_text text NOT NULL,
  role text NOT NULL,
  paid_minor integer NOT NULL,
  currency text NOT NULL CHECK (currency='EUR'),
  product_id text REFERENCES products(id),
  acquisition_quantity numeric,
  acquisition_unit text,
  package_quantity numeric,
  package_unit text,
  price_basis_json jsonb,
  UNIQUE(purchase_id, sequence),
  UNIQUE(source_candidate_id)
);

CREATE TABLE price_observations (
  id text PRIMARY KEY,
  purchase_line_id text NOT NULL UNIQUE REFERENCES purchase_lines(id),
  product_id text NOT NULL REFERENCES products(id),
  store_name text NOT NULL,
  observed_at timestamptz NOT NULL,
  paid_minor integer NOT NULL,
  currency text NOT NULL CHECK (currency='EUR'),
  basis_json jsonb NOT NULL,
  source_kind text NOT NULL DEFAULT 'receipt'
);

CREATE TABLE stock_lots (
  id text PRIMARY KEY,
  product_id text NOT NULL REFERENCES products(id),
  purchase_line_id text UNIQUE REFERENCES purchase_lines(id),
  acquired_quantity numeric NOT NULL CHECK (acquired_quantity > 0),
  remaining_quantity numeric NOT NULL CHECK (remaining_quantity >= 0),
  normalized_unit text NOT NULL CHECK (normalized_unit IN ('piece','g','ml')),
  location text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stock_movements (
  id text PRIMARY KEY,
  operation_id text NOT NULL REFERENCES operation_intents(id),
  kind text NOT NULL CHECK (kind IN ('purchase','consume','discard','transfer','correction','prepared_input','prepared_output','reversal')),
  lot_id text NOT NULL REFERENCES stock_lots(id),
  purchase_line_id text REFERENCES purchase_lines(id),
  quantity numeric NOT NULL CHECK (quantity > 0),
  normalized_unit text NOT NULL CHECK (normalized_unit IN ('piece','g','ml')),
  occurred_at timestamptz NOT NULL,
  reverses_movement_id text REFERENCES stock_movements(id),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX one_purchase_movement_per_line ON stock_movements(purchase_line_id) WHERE kind='purchase';

CREATE TABLE product_aliases (
  id text PRIMARY KEY,
  household_scope text NOT NULL DEFAULT 'default',
  store_name text,
  raw_label text NOT NULL,
  product_id text NOT NULL REFERENCES products(id),
  confirmed_at timestamptz NOT NULL,
  rejected_product_ids jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE TABLE enrichment_fields (
  id text PRIMARY KEY,
  product_id text NOT NULL REFERENCES products(id),
  field_name text NOT NULL,
  value_json jsonb NOT NULL,
  provider text NOT NULL,
  provider_record_id text,
  fetched_at timestamptz NOT NULL,
  confidence numeric,
  user_override boolean NOT NULL DEFAULT false,
  UNIQUE(product_id, field_name, provider, provider_record_id)
);
