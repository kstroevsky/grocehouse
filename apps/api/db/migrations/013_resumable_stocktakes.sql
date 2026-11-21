ALTER TABLE stocktake_sessions
  DROP CONSTRAINT stocktake_sessions_state_check;

ALTER TABLE stocktake_sessions
  ADD CONSTRAINT stocktake_sessions_state_check
  CHECK (state IN ('open','applied','cancelled'));
