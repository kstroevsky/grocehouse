-- A reviewed photo group represents one physical group even when several
-- competing quantities or perspectives produce separate source proposals.
ALTER TABLE stocktake_found_items ADD COLUMN overlap_group_id text;

CREATE UNIQUE INDEX stocktake_found_items_active_overlap_group
  ON stocktake_found_items(session_id, overlap_group_id)
  WHERE removed_at IS NULL AND overlap_group_id IS NOT NULL;
