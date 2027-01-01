-- One pending device invitation per enrolled member. Excluded from portable history.
CREATE TABLE household_invitations (
  household_id text NOT NULL,
  member_id text NOT NULL,
  invitation_hash text NOT NULL UNIQUE,
  claim_hash text UNIQUE,
  expires_at timestamptz NOT NULL,
  session_hours integer NOT NULL CHECK (session_hours BETWEEN 1 AND 720),
  PRIMARY KEY (household_id, member_id),
  FOREIGN KEY (household_id, member_id)
    REFERENCES household_memberships(household_id, member_id) ON DELETE CASCADE
);
