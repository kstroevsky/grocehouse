CREATE TABLE household_sessions (
  token_hash text PRIMARY KEY,
  household_id text NOT NULL,
  member_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY (household_id, member_id)
    REFERENCES household_memberships(household_id, member_id)
    ON DELETE CASCADE
);

CREATE INDEX household_sessions_member
  ON household_sessions(household_id, member_id);
