-- Keep membership rows for historical purchases, meals and shopping attribution.
CREATE TABLE household_departures (
  household_id text NOT NULL,
  member_id text NOT NULL,
  PRIMARY KEY (household_id, member_id),
  FOREIGN KEY (household_id, member_id)
    REFERENCES household_memberships(household_id, member_id) ON DELETE CASCADE
);

CREATE VIEW active_household_memberships AS
SELECT m.household_id, m.member_id, m.joined_at
FROM household_memberships m
WHERE NOT EXISTS (
  SELECT 1 FROM household_departures d
   WHERE d.household_id=m.household_id AND d.member_id=m.member_id
);
