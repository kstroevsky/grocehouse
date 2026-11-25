-- Characterization fixture derived from repository commit
-- f824df82223a6094c13e0c7a5f477c478083532d (2026-11-19).
-- The table definitions match apps/mobile/src/localDb.ts at that commit.
-- Queue kinds and payload shapes match the enqueueOperation call sites in App.tsx.
-- Synthetic identifiers/timestamps keep personal data out of the fixture.

CREATE TABLE local_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE pantry_cache (
  product_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  remaining_value REAL NOT NULL,
  remaining_unit TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE outbox_items (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  event_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','sending','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE receipt_sessions (
  id TEXT PRIMARY KEY,
  source_uri TEXT NOT NULL,
  source_name TEXT NOT NULL,
  fixture_id TEXT CHECK(fixture_id IN ('edeka','kaufland')),
  server_draft_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('selected','review','confirmed')),
  confirm_operation_id TEXT,
  updated_at TEXT NOT NULL
);

INSERT INTO local_meta(key,value) VALUES
  ('schema_version','2'),
  ('active_receipt_session','legacy-session');

INSERT INTO pantry_cache VALUES
  ('product:legacy','Legacy product',4,'piece','2026-11-20T10:00:00.000Z');

INSERT INTO outbox_items VALUES
  ('operation-legacy','confirm_purchase',
   '{"draftId":"draft:legacy"}',
   '2026-11-20T10:00:00.000Z','sending',3,'2026-11-20T10:00:00.000Z'),
  ('operation-pending','consume',
   '{"lotId":"lot:pending","kind":"consume","quantity":1,"unit":"piece"}',
   '2026-11-20T11:00:00.000Z','pending',1,'2026-11-20T11:00:00.000Z'),
  ('operation-failed','undo_movement',
   '{"movementId":"movement:legacy"}',
   '2026-11-20T12:00:00.000Z','failed',4,'2026-11-20T12:00:00.000Z');

INSERT INTO receipt_sessions VALUES
  ('legacy-session','file:///legacy-receipt.jpg','legacy-receipt.jpg','edeka',
   'draft:legacy','review','confirm:legacy','2026-11-20T10:00:00.000Z');
