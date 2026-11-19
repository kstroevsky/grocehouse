ALTER TABLE matching_session_metrics
  ADD COLUMN automatic_preselection_count integer NOT NULL DEFAULT 0
  CHECK (automatic_preselection_count >= 0);

UPDATE matching_session_metrics
   SET automatic_preselection_count = repeat_alias_hit_count;
