ALTER TABLE receipt_line_candidates
  ADD COLUMN product_resolution text
  CHECK (product_resolution IS NULL OR product_resolution IN (
    'retailer_alias', 'receipt_history', 'barcode', 'external_search', 'manual', 'new_product', 'generic'
  ));

ALTER TABLE receipt_drafts
  ADD COLUMN product_match_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN product_matches_reviewed_revision integer NOT NULL DEFAULT 0;

CREATE TABLE external_lookup_cache (
  provider text NOT NULL,
  lookup_key text NOT NULL,
  result_status text NOT NULL CHECK (result_status IN ('found', 'not_found')),
  response_json jsonb NOT NULL,
  fetched_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (provider, lookup_key)
);

CREATE TABLE public_price_observations (
  id text PRIMARY KEY,
  provider text NOT NULL,
  provider_record_id text NOT NULL,
  product_id text NOT NULL REFERENCES products(id),
  product_code text,
  price numeric NOT NULL CHECK (price >= 0),
  currency text NOT NULL,
  observed_on date,
  price_per text,
  receipt_quantity numeric,
  store_name text,
  location_json jsonb,
  proof_json jsonb,
  fetched_at timestamptz NOT NULL,
  UNIQUE (provider, provider_record_id)
);

CREATE INDEX public_price_observations_product_date
  ON public_price_observations(product_id, observed_on DESC);

CREATE TABLE matching_session_metrics (
  receipt_draft_id text PRIMARY KEY REFERENCES receipt_drafts(id) ON DELETE CASCADE,
  retailer_scope text NOT NULL,
  eligible_stock_line_count integer NOT NULL DEFAULT 0 CHECK (eligible_stock_line_count >= 0),
  repeat_alias_eligible_count integer NOT NULL DEFAULT 0 CHECK (repeat_alias_eligible_count >= 0),
  repeat_alias_hit_count integer NOT NULL DEFAULT 0 CHECK (repeat_alias_hit_count >= 0),
  wrong_preselection_count integer NOT NULL DEFAULT 0 CHECK (wrong_preselection_count >= 0),
  correction_count integer NOT NULL DEFAULT 0 CHECK (correction_count >= 0),
  barcode_scan_count integer NOT NULL DEFAULT 0 CHECK (barcode_scan_count >= 0),
  external_search_count integer NOT NULL DEFAULT 0 CHECK (external_search_count >= 0),
  manual_query_chars integer NOT NULL DEFAULT 0 CHECK (manual_query_chars >= 0),
  review_started_at timestamptz,
  review_completed_at timestamptz,
  review_duration_ms bigint CHECK (review_duration_ms IS NULL OR review_duration_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
