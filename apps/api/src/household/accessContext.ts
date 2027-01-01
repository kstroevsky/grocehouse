import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { DatabaseSession } from "../db/client.js";
import { householdSessionBearerToken, resolveHouseholdSession } from "./sessionAccess.js";

export const LEGACY_HOUSEHOLD_ID = "household:legacy";
export const LEGACY_MEMBER_ID = "member:legacy";

export interface AccessContext {
  householdId: string;
  memberId: string;
}

interface RequestAccessOptions {
  allowLegacyAccess?: boolean;
  requireAuthenticatedSession?: boolean;
  lockForWrite?: boolean;
}

export interface RequestAccessHeaders {
  authorization?: string | string[];
  householdId?: string | string[];
  memberId?: string | string[];
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]?.trim() || undefined;
  return value?.trim() || undefined;
}

export async function requireAccessFromHeaders(
  db: DatabaseSession,
  headers: RequestAccessHeaders,
  options: RequestAccessOptions = {},
): Promise<AccessContext> {
  const authorization = headerValue(headers.authorization);
  const sessionToken = householdSessionBearerToken(headers.authorization);
  if (sessionToken) {
    const sessionAccess = await resolveHouseholdSession(db, sessionToken, options.lockForWrite);
    if (!sessionAccess) throw apiError(401, "Authenticated session is invalid or expired");
    return { householdId: sessionAccess.householdId, memberId: sessionAccess.memberId };
  }
  if (options.requireAuthenticatedSession) {
    throw apiError(401, authorization ? "Authenticated session is invalid" : "Authenticated session is required");
  }

  const householdHeader = headerValue(headers.householdId);
  const memberHeader = headerValue(headers.memberId);
  if (Boolean(householdHeader) !== Boolean(memberHeader)) {
    throw apiError(400, "Household and member access headers must be provided together");
  }
  if (!householdHeader && options.allowLegacyAccess === false) {
    throw apiError(400, "Household and member access headers are required for this deployment");
  }

  const access = {
    householdId: householdHeader ?? LEGACY_HOUSEHOLD_ID,
    memberId: memberHeader ?? LEGACY_MEMBER_ID,
  };
  const membership = await db.query<{ household_id: string } & Record<string, unknown>>(
    `SELECT household_id
       FROM active_household_memberships
      WHERE household_id=$1 AND member_id=$2`,
    [access.householdId, access.memberId],
  );
  if (!membership.rows[0]) {
    throw apiError(404, "Household access was not found");
  }
  return access;
}

export async function requireRequestAccess(
  db: DatabaseSession,
  request: FastifyRequest,
  options: RequestAccessOptions = {},
): Promise<AccessContext> {
  return requireAccessFromHeaders(
    db,
    {
      authorization: request.headers.authorization,
      householdId: request.headers["x-groceries-household-id"],
      memberId: request.headers["x-groceries-member-id"],
    },
    options,
  );
}

function scopeHash(householdId: string): string {
  return createHash("sha256").update(householdId).digest("hex").slice(0, 12);
}

export function householdScopedId(prefix: string, householdId: string, clientId: string): string {
  if (householdId === LEGACY_HOUSEHOLD_ID) return `${prefix}:${clientId}`;
  return `${prefix}:${scopeHash(householdId)}:${clientId}`;
}

export function operationStorageId(householdId: string, clientOperationId: string): string {
  if (householdId === LEGACY_HOUSEHOLD_ID) return clientOperationId;
  const digest = createHash("sha256")
    .update(`${householdId}\0${clientOperationId}`)
    .digest("hex")
    .slice(0, 32);
  return `operation:${digest}`;
}
