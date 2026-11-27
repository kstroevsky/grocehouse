import { createHash } from "node:crypto";
import type { DatabaseSession } from "../db/client.js";
import type { AccessContext } from "./accessContext.js";

export function householdSessionTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function resolveHouseholdSession(
  db: DatabaseSession,
  token: string,
): Promise<AccessContext | undefined> {
  const result = await db.query<{
    household_id: string;
    member_id: string;
  } & Record<string, unknown>>(
    `SELECT session.household_id, session.member_id
       FROM household_sessions session
       JOIN household_memberships membership
         ON membership.household_id=session.household_id
        AND membership.member_id=session.member_id
      WHERE session.token_hash=$1
        AND session.revoked_at IS NULL
        AND (session.expires_at IS NULL OR session.expires_at > now())
      LIMIT 1`,
    [householdSessionTokenHash(token)],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return { householdId: row.household_id, memberId: row.member_id };
}
