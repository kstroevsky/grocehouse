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

  app.get("/household/members", async (request) => {
    const access = accessFor(request);
    const result = await db.query<{
      member_id: string;
      display_name: string;
    } & Record<string, unknown>>(
      `SELECT membership.member_id, member.display_name
         FROM household_memberships membership
         JOIN members member ON member.id=membership.member_id
        WHERE membership.household_id=$1
        ORDER BY member.display_name, membership.member_id`,
      [access.householdId],
    );
    return {
      members: result.rows.map((row) => ({
        memberId: row.member_id,
        displayName: row.display_name,
      })),
    };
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
