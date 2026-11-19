ALTER TABLE receipt_drafts
  ADD COLUMN duplicate_review_state text NOT NULL DEFAULT 'clear'
    CHECK (duplicate_review_state IN ('clear', 'needs_review', 'same_purchase', 'distinct_purchase')),
  ADD COLUMN duplicate_match_draft_id text REFERENCES receipt_drafts(id),
  ADD COLUMN duplicate_match_reason text
    CHECK (duplicate_match_reason IS NULL OR duplicate_match_reason IN ('source_hash', 'content_fingerprint', 'retailer_time_total', 'fiscal_identity'));

CREATE TABLE receipt_import_identities (
  draft_id text PRIMARY KEY REFERENCES receipt_drafts(id) ON DELETE CASCADE,
  source_sha256 text NOT NULL,
  fiscal_identity_key text,
  retailer_identity_key text NOT NULL,
  content_fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX receipt_import_identities_source_sha256
  ON receipt_import_identities(source_sha256);

CREATE INDEX receipt_import_identities_fiscal_identity_key
  ON receipt_import_identities(fiscal_identity_key)
  WHERE fiscal_identity_key IS NOT NULL;

CREATE INDEX receipt_import_identities_retailer_identity_key
  ON receipt_import_identities(retailer_identity_key);

CREATE INDEX receipt_import_identities_content_fingerprint
  ON receipt_import_identities(content_fingerprint);
