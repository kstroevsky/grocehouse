-- Ownership is local access policy, never inferred from imported household history.
CREATE TABLE household_owners (
  household_id text PRIMARY KEY,
  member_id text NOT NULL,
  UNIQUE (household_id, member_id),
  FOREIGN KEY (household_id, member_id)
    REFERENCES household_memberships(household_id, member_id) ON DELETE CASCADE
);

-- Device invitations still require a membership. New-person invitations reserve
-- a fresh ID without creating a member until the recipient accepts.
ALTER TABLE household_invitations
  DROP CONSTRAINT household_invitations_household_id_member_id_fkey,
  ADD COLUMN invited_name text,
  ADD COLUMN issued_by text,
  ADD COLUMN enrolled_member_id text GENERATED ALWAYS AS
    (CASE WHEN invited_name IS NULL THEN member_id END) STORED,
  ADD CHECK ((invited_name IS NULL) = (issued_by IS NULL)),
  ADD FOREIGN KEY (household_id, enrolled_member_id)
    REFERENCES household_memberships(household_id, member_id) ON DELETE CASCADE,
  ADD FOREIGN KEY (household_id, issued_by)
    REFERENCES household_owners(household_id, member_id) ON DELETE CASCADE;

CREATE UNIQUE INDEX household_pending_new_member ON household_invitations(household_id)
  WHERE issued_by IS NOT NULL;
