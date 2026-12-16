-- Bind returned photo proposals to their server-generated overlap groups.
-- Historical found-item drafts are preserved without requiring a backfill.
CREATE TABLE stocktake_photo_proposals (
  session_id text NOT NULL REFERENCES stocktake_sessions(id) ON DELETE CASCADE,
  proposal_id text NOT NULL,
  overlap_group_id text,
  PRIMARY KEY (session_id, proposal_id)
);
