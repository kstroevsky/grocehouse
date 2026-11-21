ALTER TABLE receipt_line_candidates
  DROP CONSTRAINT IF EXISTS receipt_line_candidates_product_resolution_check;

ALTER TABLE receipt_line_candidates
  ADD CONSTRAINT receipt_line_candidates_product_resolution_check
  CHECK (product_resolution IS NULL OR product_resolution IN (
    'retailer_alias', 'receipt_history', 'barcode', 'external_search', 'manual', 'new_product', 'generic', 'recovery_photo'
  ));

CREATE TABLE receipt_recovery_photos (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  receipt_draft_id text NOT NULL REFERENCES receipt_drafts(id) ON DELETE CASCADE,
  client_photo_id text NOT NULL,
  media_storage_key text NOT NULL,
  original_name text NOT NULL,
  content_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256 text NOT NULL,
  created_by_member_id text NOT NULL REFERENCES members(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(household_id, receipt_draft_id, client_photo_id)
);

CREATE INDEX receipt_recovery_photos_draft_created
  ON receipt_recovery_photos(household_id, receipt_draft_id, created_at, id);

CREATE TABLE receipt_recovery_candidates (
  id text PRIMARY KEY,
  recovery_photo_id text NOT NULL REFERENCES receipt_recovery_photos(id) ON DELETE CASCADE,
  client_candidate_id text NOT NULL,
  provider text NOT NULL,
  provider_version text,
  label text,
  brand text,
  barcode text,
  pack_quantity numeric CHECK (pack_quantity IS NULL OR pack_quantity > 0),
  pack_unit text CHECK (pack_unit IS NULL OR pack_unit IN ('piece','g','kg','ml','l')),
  product_id text REFERENCES products(id) ON DELETE SET NULL,
  source_region jsonb,
  confidence numeric CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  payload_hash text NOT NULL,
  state text NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed','assigned','rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(recovery_photo_id, client_candidate_id),
  CHECK ((pack_quantity IS NULL) = (pack_unit IS NULL))
);

CREATE INDEX receipt_recovery_candidates_photo_created
  ON receipt_recovery_candidates(recovery_photo_id, created_at, id);

CREATE TABLE receipt_recovery_assignments (
  id text PRIMARY KEY,
  client_assignment_id text NOT NULL,
  recovery_candidate_id text NOT NULL REFERENCES receipt_recovery_candidates(id) ON DELETE CASCADE,
  receipt_line_id text NOT NULL REFERENCES receipt_line_candidates(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  payload_hash text NOT NULL,
  state text NOT NULL CHECK (state IN ('accepted','rejected','superseded')),
  confirmed_by_member_id text NOT NULL REFERENCES members(id) ON DELETE RESTRICT,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz,
  UNIQUE(recovery_candidate_id, client_assignment_id)
);

CREATE UNIQUE INDEX receipt_recovery_assignments_active_candidate
  ON receipt_recovery_assignments(recovery_candidate_id)
  WHERE state='accepted';

CREATE UNIQUE INDEX receipt_recovery_assignments_active_line
  ON receipt_recovery_assignments(receipt_line_id)
  WHERE state='accepted';

CREATE INDEX receipt_recovery_assignments_line_history
  ON receipt_recovery_assignments(receipt_line_id, confirmed_at DESC, id);
