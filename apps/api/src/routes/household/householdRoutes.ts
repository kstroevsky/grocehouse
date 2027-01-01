import { endMembership } from "../../household/memberAdmin.js";
import { inviteNewMember } from "../../household/invitations.js";
import { householdSessionBearerToken } from "../../household/sessionAccess.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import {
  decodeHouseholdBackup,
  exportHouseholdBackup,
  householdBackupSummary,
} from "../../household/householdBackup.js";
import {
  HouseholdBackupImportConflictError,
  HouseholdBackupSchemaError,
  importHouseholdBackup,
} from "../../household/householdBackupImport.js";
import { householdPantrySyncResult, householdSnapshotSyncResult } from "../../household/householdSync.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type HouseholdListReader = (db: DatabaseSession, householdId: string) => Promise<unknown[]>;
type HouseholdValueReader = (db: DatabaseSession, householdId: string) => Promise<unknown>;

const HOUSEHOLD_BACKUP_HTTP_LIMIT_BYTES = 4 * 1024 * 1024;

function householdBackupTooLargeMessage(databaseKind: Database["kind"]): string {
  const databaseName = databaseKind === "pglite" ? "PGlite" : "PostgreSQL";
  return `Logical household backup exceeds the 4 MiB API limit. Use the ${databaseName} backup plus retained receipt media recovery procedure.`;
}

interface HouseholdRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  loadPantry: HouseholdListReader;
  loadOpenStocktake: HouseholdValueReader;
  historyMovements: HouseholdListReader;
  historyPurchases: HouseholdListReader;
  historyPrices: HouseholdListReader;
  loadProducts: HouseholdListReader;
  matchingMetricsSummary: HouseholdValueReader;
}

export function registerHouseholdRoutes(
  app: FastifyInstance,
  {
    db,
    accessFor,
    apiError,
    loadPantry,
    loadOpenStocktake,
    historyMovements,
    historyPurchases,
    historyPrices,
    loadProducts,
    matchingMetricsSummary,
  }: HouseholdRouteDependencies,
): void {
  app.get("/household/backup", async (request) => {
    const access = accessFor(request);
    const backup = await exportHouseholdBackup(db, access.householdId);
    if (Buffer.byteLength(JSON.stringify(backup)) > HOUSEHOLD_BACKUP_HTTP_LIMIT_BYTES) {
      throw apiError(413, householdBackupTooLargeMessage(db.kind));
    }
    return { backup };
  });

  app.get<{ Querystring: { revision?: string } }>("/household/sync", async (request) => {
    const access = accessFor(request);
    const knownRevision = request.query.revision?.trim();
    if (knownRevision && knownRevision.length > 200) throw apiError(400, "Household sync revision is too long");
    return db.transaction(async (tx) => {
      await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const pantry = await loadPantry(tx, access.householdId);
      return { sync: householdPantrySyncResult(access.householdId, pantry, knownRevision) };
    });
  });

  app.get("/household/members", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const authenticated = Boolean(householdSessionBearerToken(request.headers.authorization));
    const access = accessFor(request);
    const result = await db.query<{
      member_id: string;
      display_name: string;
      owner_id: string | null;
      pending_id: string | null;
      invited_name: string | null;
      expires_at: Date | string | null;
    } & Record<string, unknown>>(
      `SELECT membership.member_id, member.display_name, o.member_id AS owner_id,
              i.member_id AS pending_id, i.invited_name, i.expires_at
         FROM active_household_memberships membership
         JOIN members member ON member.id=membership.member_id
         LEFT JOIN household_owners o ON o.household_id=membership.household_id AND o.member_id=membership.member_id
         LEFT JOIN household_invitations i ON i.household_id=o.household_id AND i.issued_by=o.member_id
           AND i.expires_at>now() AND o.member_id=$2 AND $3::boolean
        WHERE membership.household_id=$1
        ORDER BY member.display_name, membership.member_id`,
      [access.householdId, access.memberId, authenticated],
    );
    return {
      members: result.rows.map((row) => ({
        memberId: row.member_id,
        displayName: row.display_name,
        ...(row.owner_id ? { owner: true } : {}),
        ...(authenticated && row.member_id === access.memberId && !row.owner_id
          && result.rows.some(member => member.owner_id) ? { canLeave: true } : {}),
        ...(authenticated && row.owner_id === access.memberId ? { canInvite: true } : {}),
        ...(row.pending_id && row.expires_at ? { pendingInvitation: {
          id: row.pending_id, displayName: row.invited_name, expiresAt: new Date(row.expires_at).toISOString(),
        } } : {}),
      })),
    };
  });

  app.delete<{ Params: { memberId: string } }>("/household/members/:memberId", async request => {
    const actor = accessFor(request);
    if (!householdSessionBearerToken(request.headers.authorization)) throw apiError(401, "Sign in to manage membership");
    const result = await endMembership(db, actor, request.params.memberId);
    if (result === "forbidden") throw apiError(403, "Only the owner can remove another member");
    if (result === "owner-required") throw apiError(409, "Assign another owner before leaving");
    if (result === "missing") throw apiError(404, "Active membership not found");
    return { ended: true };
  });

  app.post("/household/invitations", { bodyLimit: 1024 }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const access = accessFor(request);
    if (!householdSessionBearerToken(request.headers.authorization)) throw apiError(401, "Sign in to invite members");
    const body = request.body;
    if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || !("displayName" in body)
      || typeof body.displayName !== "string" || !body.displayName.trim() || body.displayName.trim().length > 120
      || /[\u0000-\u001f\u007f]/.test(body.displayName)) throw apiError(400, "Provide one member name");
    const result = await inviteNewMember(db, access, body.displayName.trim());
    if (result === "forbidden") throw apiError(403, "Only the household owner can invite members");
    if (result === "conflict") throw apiError(409, "Name already in use or invitation pending. Refresh members.");
    return result;
  });

  app.delete<{ Params: { id: string } }>("/household/invitations/:id", async request => {
    const access = accessFor(request);
    if (!householdSessionBearerToken(request.headers.authorization)) throw apiError(401, "Sign in to cancel invitations");
    const result = await db.query(
      `DELETE FROM household_invitations WHERE household_id=$1 AND issued_by=$2 AND member_id=$3 RETURNING 1`,
      [access.householdId, access.memberId, request.params.id],
    );
    if (!result.rows.length) throw apiError(404, "Invitation unavailable. Refresh members.");
    return { cancelled: true };
  });

  app.get<{ Querystring: { revision?: string } }>("/household/snapshot", async (request) => {
    const access = accessFor(request);
    const knownRevision = request.query.revision?.trim();
    if (knownRevision && knownRevision.length > 200) throw apiError(400, "Household snapshot revision is too long");
    return db.transaction(async (tx) => {
      await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const snapshot = {
        pantry: await loadPantry(tx, access.householdId),
        stocktake: await loadOpenStocktake(tx, access.householdId) ?? null,
        movements: await historyMovements(tx, access.householdId),
        purchases: await historyPurchases(tx, access.householdId),
        prices: await historyPrices(tx, access.householdId),
        products: await loadProducts(tx, access.householdId),
        matchingMetrics: await matchingMetricsSummary(tx, access.householdId),
      };
      return { sync: householdSnapshotSyncResult(access.householdId, snapshot, knownRevision) };
    });
  });

  const backupRouteOptions = {
    bodyLimit: HOUSEHOLD_BACKUP_HTTP_LIMIT_BYTES,
    errorHandler(error: Error & { code?: string }) {
      if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        throw apiError(413, householdBackupTooLargeMessage(db.kind));
      }
      throw error;
    },
  };

  app.post(
    "/household/backup/validate",
    backupRouteOptions,
    async (request) => {
      const access = accessFor(request);
      try {
        return { valid: true, summary: householdBackupSummary(decodeHouseholdBackup(request.body, access.householdId)) };
      } catch (error) {
        throw apiError(400, error instanceof Error ? error.message : "Invalid household backup");
      }
    },
  );

  app.post(
    "/household/backup/import",
    backupRouteOptions,
    async (request) => {
      const access = accessFor(request);
      let backup;
      try {
        backup = decodeHouseholdBackup(request.body, access.householdId);
      } catch (error) {
        throw apiError(400, error instanceof Error ? error.message : "Invalid household backup");
      }
      try {
        return { result: await importHouseholdBackup(db, backup) };
      } catch (error) {
        if (error instanceof HouseholdBackupImportConflictError) throw apiError(409, error.message);
        if (error instanceof HouseholdBackupSchemaError) throw apiError(400, error.message);
        throw error;
      }
    },
  );
}
