import { randomBytes, randomUUID } from "node:crypto";
import type { Database, DatabaseSession } from "../db/database.js";
import type { AccessContext } from "./accessContext.js";
import { householdSessionTokenHash, revokeHouseholdSession } from "./sessionAccess.js";

// Only the operator CLI can grant access to an existing identity. A replacement cancels an unclaimed code.
export async function issueInvitation(db: DatabaseSession, access: AccessContext, hours: number) {
  const code = "invite_" + randomBytes(32).toString("base64url");
  const result = await db.query<{ expires_at: Date | string }>(
    `INSERT INTO household_invitations (household_id, member_id, invitation_hash, expires_at, session_hours)
     SELECT household_id, member_id, $3, now() + interval '24 hours', $4
       FROM active_household_memberships WHERE household_id=$1 AND member_id=$2
     ON CONFLICT (household_id, member_id) DO UPDATE SET
       invitation_hash=excluded.invitation_hash, expires_at=excluded.expires_at,
       claim_hash=NULL, session_hours=excluded.session_hours
     RETURNING expires_at`,
    [access.householdId, access.memberId, householdSessionTokenHash(code), hours],
  );
  if (!result.rows[0]) throw new Error("Household membership was not found");
  return { code, expiresAt: new Date(result.rows[0].expires_at).toISOString() };
}

export async function cancelInvitation(db: DatabaseSession, access: AccessContext) {
  const result = await db.query(
    "DELETE FROM household_invitations WHERE household_id=$1 AND member_id=$2 RETURNING 1",
    [access.householdId, access.memberId],
  );
  return result.rows.length === 1;
}

// The claim is not an active session. Mobile must save it securely before accepting.
export async function prepareInvitation(db: DatabaseSession, code: string) {
  if (!/^invite_[\w-]{43}$/.test(code)) return;
  const token = randomBytes(32).toString("base64url");
  const result = await db.query<{ household_name: string; member_name: string }>(
    `UPDATE household_invitations i SET claim_hash=$2
       FROM households h
      WHERE i.invitation_hash=$1 AND i.expires_at>now()
        AND h.id=i.household_id
      RETURNING h.display_name AS household_name, COALESCE(i.invited_name, (SELECT display_name FROM members WHERE id=i.member_id)) AS member_name`,
    [householdSessionTokenHash(code), householdSessionTokenHash(token)],
  );
  const row = result.rows[0];
  if (row) return { token, householdName: row.household_name, memberName: row.member_name };
}

export async function acceptInvitation(db: Database, token: string) {
  if (!/^[\w-]{43}$/.test(token)) return false;
  return db.transaction(async tx => {
    const hash = householdSessionTokenHash(token);
    const result = await tx.query<{
      household_id: string; member_id: string; invited_name: string | null; session_hours: number;
    }>(
      `DELETE FROM household_invitations WHERE claim_hash=$1 AND expires_at>now()
       RETURNING household_id, member_id, invited_name, session_hours`, [hash],
    );
    const claim = result.rows[0];
    if (!claim) return false;
    if (claim.invited_name !== null) {
      await tx.query("INSERT INTO members(id,display_name) VALUES($1,$2)", [claim.member_id, claim.invited_name]);
      await tx.query("INSERT INTO household_memberships(household_id,member_id) VALUES($1,$2)",
        [claim.household_id, claim.member_id]);
    }
    await tx.query(
      `INSERT INTO household_sessions (household_id, member_id, token_hash, expires_at)
       VALUES($1,$2,$3,now() + $4::int * interval '1 hour')`,
      [claim.household_id, claim.member_id, hash, claim.session_hours],
    );
    return true;
  });
}

export async function cancelInvitationClaim(db: Database, token: string): Promise<boolean> {
  if (!/^[\w-]{43}$/.test(token)) return false;
  await db.transaction(async tx => {
    // Serialize with the acceptance DELETE. If it won, the next statement sees
    // the session it committed. Otherwise the invitation can be previewed again.
    await tx.query("UPDATE household_invitations SET claim_hash=NULL WHERE claim_hash=$1",
      [householdSessionTokenHash(token)]);
    await revokeHouseholdSession(tx, token);
  });
  // An already invalidated token has the same outcome as a successful cancellation.
  return true;
}

export async function inviteNewMember(db: Database, access: AccessContext, name: string) {
  return db.transaction(async tx => {
    const { householdId, memberId } = access;
    const owner = await tx.query("SELECT 1 FROM household_owners WHERE household_id=$1 AND member_id=$2 FOR UPDATE",
      [householdId, memberId]);
    if (!owner.rows.length) return "forbidden";
    await tx.query("DELETE FROM household_invitations WHERE household_id=$1 AND issued_by=$2 AND expires_at<=now()",
      [householdId, memberId]);
    const code = "invite_" + randomBytes(32).toString("base64url");
    const result = await tx.query<{ id: string; expires_at: Date | string }>(
      `INSERT INTO household_invitations(household_id, issued_by, member_id, invited_name, invitation_hash, expires_at, session_hours)
       SELECT $1,$2,$3,$4,$5,now() + interval '24 hours',720
       WHERE NOT EXISTS (SELECT 1 FROM active_household_memberships hm JOIN members m ON m.id=hm.member_id
                         WHERE hm.household_id=$1 AND lower(trim(m.display_name))=lower($4))
       ON CONFLICT DO NOTHING RETURNING member_id AS id, expires_at`,
      [householdId, memberId, "member:" + randomUUID(), name, householdSessionTokenHash(code)],
    );
    const row = result.rows[0];
    if (!row) return "conflict";
    return { id: row.id, displayName: name, code, expiresAt: new Date(row.expires_at).toISOString() };
  });
}
