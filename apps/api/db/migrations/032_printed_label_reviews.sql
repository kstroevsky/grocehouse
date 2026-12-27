-- Legacy rows and first observations occupy revision zero. Subsequent
-- package checks append a new row under the existing stock-lot lock.
CREATE UNIQUE INDEX stock_lot_evidence_printed_revision
  ON stock_lot_evidence(household_id, lot_id, (COALESCE((value_json->>'revision')::integer, 0)))
  WHERE kind='printed_expiry';
DROP INDEX stock_lot_evidence_one_printed_expiry;
