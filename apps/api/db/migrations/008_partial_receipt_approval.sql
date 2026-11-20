ALTER TABLE receipt_line_candidates
  ADD COLUMN confirmation_state text NOT NULL DEFAULT 'pending'
    CHECK (confirmation_state IN ('pending','confirmed')),
  ADD COLUMN confirmed_operation_id text REFERENCES operation_intents(id);

UPDATE receipt_line_candidates AS candidate
   SET confirmation_state='confirmed',
       confirmed_operation_id=purchase.operation_id
  FROM purchase_lines AS purchase_line
  JOIN purchases AS purchase ON purchase.id=purchase_line.purchase_id
 WHERE purchase_line.source_candidate_id=candidate.id;

ALTER TABLE receipt_line_candidates
  ADD CONSTRAINT receipt_line_candidates_confirmation_consistency
  CHECK (
    (confirmation_state='pending' AND confirmed_operation_id IS NULL)
    OR (confirmation_state='confirmed' AND confirmed_operation_id IS NOT NULL)
  );

CREATE INDEX receipt_line_candidates_pending_by_draft
  ON receipt_line_candidates(draft_id, confirmation_state);
