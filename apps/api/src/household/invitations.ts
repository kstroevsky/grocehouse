import { randomBytes } from "node:crypto";
import type { DatabaseSession } from "../db/database.js";
import type { AccessContext } from "./accessContext.js";
import { householdSessionTokenHash } from "./sessionAccess.js";

// Only the operator CLI can issue invitations. A replacement cancels an unclaimed code.
export async function issueInvitation(db: DatabaseSession, access: AccessContext, hours: number) {
  const code = "invite_" + randomBytes(32).toString("base64url");
  const result = await db.query<{ expires_at: Date | string }>(
    `INSERT INTO household_invitations (household_id, member_id, invitation_hash, expires_at, session_hours)
     SELECT household_id, member_id, $3, now() + interval '24 hours', $4
       FROM household_memberships WHERE household_id=$1 AND member_id=$2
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
       FROM households h, members m
      WHERE i.invitation_hash=$1 AND i.expires_at>now()
        AND h.id=i.household_id AND m.id=i.member_id
      RETURNING h.display_name AS household_name, m.display_name AS member_name`,
    [householdSessionTokenHash(code), householdSessionTokenHash(token)],
  );
  const row = result.rows[0];
  if (row) return { token, householdName: row.household_name, memberName: row.member_name };
}

export async function acceptInvitation(db: DatabaseSession, token: string) {
  if (!/^[\w-]{43}$/.test(token)) return false;
  // Consume the claim and activate the device in the same statement. A lost
  // response can be reconciled via the existing GET /session with this token.
  const result = await db.query(
    `WITH claimed AS (
       DELETE FROM household_invitations WHERE claim_hash=$1 AND expires_at>now()
       RETURNING household_id, member_id, claim_hash, session_hours
     )
     INSERT INTO household_sessions (household_id, member_id, token_hash, expires_at)
     SELECT household_id, member_id, claim_hash, now() + session_hours * interval '1 hour'
       FROM claimed RETURNING 1`,
    [householdSessionTokenHash(token)],
  );
  return result.rows.length === 1;
}
