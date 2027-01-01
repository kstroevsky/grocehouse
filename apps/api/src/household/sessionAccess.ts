import { createHash, randomBytes } from "node:crypto";
import type { Database, DatabaseSession } from "../db/client.js";
import type { AccessContext } from "./accessContext.js";

export function householdSessionTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function householdSessionBearerToken(value: string | string[] | undefined): string | undefined {
  const authorization = Array.isArray(value) ? value[0]?.trim() : value?.trim();
  if (!authorization) return undefined;
  return /^Bearer\s+([^\s]+)$/i.exec(authorization)?.[1];
}

export interface IssuedHouseholdSession {
  token: string;
  expiresAt: string;
}

export async function issueHouseholdSession(
  db: DatabaseSession,
  access: AccessContext,
  expiresAt: Date,
): Promise<IssuedHouseholdSession> {
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
    throw new Error("Household session expiry must be in the future");
  }
  const token = randomBytes(32).toString("base64url");
  const result = await db.query<{ token_hash: string } & Record<string, unknown>>(
    `INSERT INTO household_sessions(token_hash, household_id, member_id, expires_at)
     SELECT $1, membership.household_id, membership.member_id, $4
       FROM active_household_memberships membership
      WHERE membership.household_id=$2 AND membership.member_id=$3
     RETURNING token_hash`,
    [householdSessionTokenHash(token), access.householdId, access.memberId, expiresAt.toISOString()],
  );
  if (!result.rows[0]) throw new Error("Household membership was not found");
  return { token, expiresAt: expiresAt.toISOString() };
}

export async function revokeHouseholdSession(db: DatabaseSession, token: string): Promise<boolean> {
  const result = await db.query<{ token_hash: string } & Record<string, unknown>>(
    `UPDATE household_sessions
        SET revoked_at=now()
      WHERE token_hash=$1 AND revoked_at IS NULL
      RETURNING token_hash`,
    [householdSessionTokenHash(token)],
  );
  return result.rows[0] !== undefined;
}

export async function resolveHouseholdSession(
  db: DatabaseSession,
  token: string,
  lockForWrite = false,
): Promise<(AccessContext & { expiresAt?: string }) | undefined> {
  const result = await db.query<{
    household_id: string;
    member_id: string;
    expires_at: Date | string | null;
  } & Record<string, unknown>>(
    `SELECT session.household_id, session.member_id, session.expires_at
       FROM household_sessions session
       JOIN active_household_memberships membership
         ON membership.household_id=session.household_id
        AND membership.member_id=session.member_id
      WHERE session.token_hash=$1
        AND session.revoked_at IS NULL
        AND (session.expires_at IS NULL OR session.expires_at > now())
      LIMIT 1 ${lockForWrite ? "FOR SHARE OF session" : ""}`,
    [householdSessionTokenHash(token)],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return {
    householdId: row.household_id,
    memberId: row.member_id,
    ...(row.expires_at ? { expiresAt: new Date(row.expires_at).toISOString() } : {}),
  };
}

// Lock every reviewed row in the same order, including the caller. Competing
// sign-outs cannot leave two phones each revoking the other one's session.
async function sessionSnapshot(db: DatabaseSession, token: string, lock: boolean) {
  const current = householdSessionTokenHash(token);
  const { rows } = await db.query<{ token_hash: string }>(
    `SELECT s.token_hash FROM household_sessions s
       JOIN household_sessions caller ON caller.household_id=s.household_id AND caller.member_id=s.member_id
      WHERE caller.token_hash=$1 AND s.revoked_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at > now())
      ORDER BY s.token_hash ${lock ? "FOR UPDATE OF s" : ""}`,
    [current],
  );
  if (!rows.some(row => row.token_hash === current)) return null;
  const others = rows.map(row => row.token_hash).filter(hash => hash !== current);
  // Bind the review to the caller and the exact set, even if the count stays unchanged.
  const revision = createHash("sha256").update(JSON.stringify([current, ...others])).digest("hex");
  return { others, revision };
}

export async function reviewOtherSessions(db: DatabaseSession, token: string) {
  const snapshot = await sessionSnapshot(db, token, false);
  return snapshot && { count: snapshot.others.length, revision: snapshot.revision };
}

export async function revokeOtherSessions(db: Database, token: string, revision: string) {
  return db.transaction(async tx => {
    const snapshot = await sessionSnapshot(tx, token, true);
    if (!snapshot) return null;
    if (snapshot.revision !== revision) return "stale";
    // A concurrent new login after the snapshot must never join this update.
    const result = await tx.query(
      "UPDATE household_sessions SET revoked_at=now() WHERE token_hash=ANY($1::text[]) AND revoked_at IS NULL RETURNING 1",
      [snapshot.others],
    );
    return { revoked: result.rows.length };
  });
}
