import type { Database } from "../db/database.js";
import type { AccessContext } from "./accessContext.js";

// Operator-only. Never attach an existing member identity by guessing its ID.
export async function registerHouseholdMember(
  db: Database,
  { householdId, memberId }: AccessContext,
  memberName: string,
  newHouseholdName?: string,
): Promise<void> {
  if (![householdId, memberId].every(id => /^[A-Za-z0-9._:-]{1,120}$/.test(id))) {
    throw new Error("Provide stable household and member IDs without spaces.");
  }
  for (const name of newHouseholdName === undefined ? [memberName] : [memberName, newHouseholdName]) {
    if (!name.trim() || name.trim().length > 120) throw new Error("Display names must contain 1–120 characters.");
  }
  await db.transaction(async tx => {
    if (newHouseholdName !== undefined) {
      await tx.query("INSERT INTO households(id,display_name) VALUES($1,$2)", [householdId, newHouseholdName.trim()]);
    }
    await tx.query("INSERT INTO members(id,display_name) VALUES($1,$2)", [memberId, memberName.trim()]);
    await tx.query("INSERT INTO household_memberships(household_id,member_id) VALUES($1,$2)", [householdId, memberId]);
  });
}

export async function revokeMemberSessions(db: Database, access: AccessContext): Promise<number> {
  const result = await db.query<{ count: number }>(
    `WITH revoked AS (
       UPDATE household_sessions SET revoked_at=now()
        WHERE household_id=$1 AND member_id=$2 AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at>now())
       RETURNING 1
     ) SELECT count(*)::int AS count FROM revoked`,
    [access.householdId, access.memberId],
  );
  return result.rows[0]!.count;
}
