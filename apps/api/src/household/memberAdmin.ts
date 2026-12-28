import { cancelInvitation } from "./invitations.js";
import type { Database, DatabaseSession } from "../db/database.js";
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
    if (newHouseholdName !== undefined) {
      await tx.query("INSERT INTO household_owners(household_id,member_id) VALUES($1,$2)", [householdId, memberId]);
    }
  });
}

export async function setHouseholdOwner(db: Database, access: AccessContext) {
  await db.transaction(async tx => {
    const params = [access.householdId, access.memberId];
    await tx.query("SELECT id FROM households WHERE id=$1 FOR UPDATE", [access.householdId]);
    const member = await tx.query("SELECT 1 FROM active_household_memberships WHERE household_id=$1 AND member_id=$2", params);
    if (!member.rows.length) throw new Error("Active household membership was not found");
    // Deleting the old designation also cancels its invitations. A failed
    // membership check rolls both changes back.
    await tx.query("DELETE FROM household_owners WHERE household_id=$1 AND member_id<>$2", params);
    await tx.query("INSERT INTO household_owners(household_id,member_id) VALUES($1,$2) ON CONFLICT DO NOTHING", params);
  });
}

export async function revokeMemberSessions(db: Database, access: AccessContext): Promise<number> {
  return db.transaction(tx => endMemberAccess(tx, access));
}

async function endMemberAccess(tx: DatabaseSession, access: AccessContext): Promise<number> {
  const params = [access.householdId, access.memberId];
  // Delete first so a racing claim either loses or commits before the update.
  await cancelInvitation(tx, access);
  await tx.query("DELETE FROM household_invitations WHERE household_id=$1 AND issued_by=$2", params);
  const result = await tx.query<{ count: number }>(
    `WITH revoked AS (
       UPDATE household_sessions SET revoked_at=now()
        WHERE household_id=$1 AND member_id=$2 AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at>now())
       RETURNING 1
     ) SELECT count(*)::int AS count FROM revoked`,
    params,
  );
  return result.rows[0]!.count;
}

export async function endMembership(db: Database, actor: AccessContext, memberId: string) {
  return db.transaction(async tx => {
    // Serialize departures with owner changes. A household must retain its owner.
    await tx.query("SELECT id FROM households WHERE id=$1 FOR UPDATE", [actor.householdId]);
    const owner = (await tx.query<{ member_id: string }>(
      "SELECT member_id FROM household_owners WHERE household_id=$1", [actor.householdId],
    )).rows[0]?.member_id;
    if (memberId !== actor.memberId && owner !== actor.memberId) return "forbidden";
    if (!owner || owner === memberId) return "owner-required";
    const removed = await tx.query(
      `INSERT INTO household_departures(household_id,member_id)
       SELECT household_id,member_id FROM active_household_memberships
        WHERE household_id=$1 AND member_id=$2 RETURNING 1`,
      [actor.householdId, memberId],
    );
    if (!removed.rows.length) return "missing";
    await endMemberAccess(tx, { householdId: actor.householdId, memberId });
    return "ended";
  });
}
