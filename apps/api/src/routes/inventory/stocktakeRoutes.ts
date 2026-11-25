import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  applyStocktakeRequestSchema,
  createStocktakeRequestSchema,
  updateStocktakeItemRequestSchema,
} from "@groceries/contracts";
import {
  householdScopedId,
  operationStorageId,
  type AccessContext,
} from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../../operationIntents.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type StocktakeReader = (db: DatabaseSession, householdId: string, clientSessionId: string) => Promise<unknown>;
type OpenStocktakeReader = (db: DatabaseSession, householdId: string) => Promise<unknown>;
type PantryReader = (db: DatabaseSession, householdId: string) => Promise<unknown[]>;

interface StocktakeRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  loadStocktake: StocktakeReader;
  loadOpenStocktake: OpenStocktakeReader;
  loadPantry: PantryReader;
}

export function registerStocktakeRoutes(
  app: FastifyInstance,
  {
    db,
    accessFor,
    apiError,
    loadStocktake,
    loadOpenStocktake,
    loadPantry,
  }: StocktakeRouteDependencies,
): void {
  app.post("/stocktakes", async (request) => {
    const access = accessFor(request);
    const parsed = createStocktakeRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stocktake request");
    const body = parsed.data;
    const storageSessionId = householdScopedId("stocktake", access.householdId, body.sessionId);
    const householdOpenLockId = householdScopedId("stocktake-open", access.householdId, "household");

    const resolvedSessionId = await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [householdOpenLockId]);
      const existingResult = await tx.query<{
        id: string;
        location_scope: string | null;
      } & Record<string, unknown>>(
        `SELECT id, location_scope
           FROM stocktake_sessions
          WHERE household_id=$1 AND client_session_id=$2`,
        [access.householdId, body.sessionId],
      );
      const existing = existingResult.rows[0];
      if (existing) {
        if ((existing.location_scope ?? undefined) !== body.locationScope) {
          throw apiError(409, `Stocktake ${body.sessionId} already exists with a different location scope`);
        }
        return body.sessionId;
      }

      const openResult = await tx.query<{
        client_session_id: string;
        location_scope: string | null;
      } & Record<string, unknown>>(
        `SELECT client_session_id, location_scope
           FROM stocktake_sessions
          WHERE household_id=$1 AND state='open'
          ORDER BY created_at, id
          LIMIT 1`,
        [access.householdId],
      );
      const open = openResult.rows[0];
      if (open) {
        if ((open.location_scope ?? undefined) !== body.locationScope) {
          throw apiError(409, `An open stocktake already exists with a different location scope`);
        }
        return open.client_session_id;
      }

      await tx.query(
        `INSERT INTO stocktake_sessions
          (id, household_id, client_session_id, location_scope, created_by_member_id)
         VALUES($1,$2,$3,$4,$5)`,
        [storageSessionId, access.householdId, body.sessionId, body.locationScope ?? null, access.memberId],
      );

      const lots = body.locationScope === undefined
        ? await tx.query<{
            id: string;
            product_id: string;
            remaining_quantity: number | string;
            normalized_unit: "piece" | "g" | "ml";
            location: string | null;
          } & Record<string, unknown>>(
            `SELECT id, product_id, remaining_quantity, normalized_unit, location
               FROM stock_lots
              WHERE household_id=$1 AND remaining_quantity > 0
              ORDER BY created_at, id`,
            [access.householdId],
          )
        : await tx.query<{
            id: string;
            product_id: string;
            remaining_quantity: number | string;
            normalized_unit: "piece" | "g" | "ml";
            location: string | null;
          } & Record<string, unknown>>(
            `SELECT id, product_id, remaining_quantity, normalized_unit, location
               FROM stock_lots
              WHERE household_id=$1 AND remaining_quantity > 0 AND location=$2
              ORDER BY created_at, id`,
            [access.householdId, body.locationScope],
          );

      for (const lot of lots.rows) {
        const itemKey = createHash("sha256").update(`${body.sessionId}\0${lot.id}`).digest("hex").slice(0, 32);
        const itemId = householdScopedId("stocktake-item", access.householdId, itemKey);
        await tx.query(
          `INSERT INTO stocktake_items
            (id, session_id, lot_id, product_id, expected_quantity, normalized_unit, location)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            itemId,
            storageSessionId,
            lot.id,
            lot.product_id,
            lot.remaining_quantity,
            lot.normalized_unit,
            lot.location,
          ],
        );
      }
      return body.sessionId;
    });

    return { stocktake: await loadStocktake(db, access.householdId, resolvedSessionId) };
  });

  app.get<{ Params: { sessionId: string } }>("/stocktakes/:sessionId", async (request) => {
    const access = accessFor(request);
    return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
  });

  app.get("/stocktakes/open", async (request) => {
    const access = accessFor(request);
    return { stocktake: await loadOpenStocktake(db, access.householdId) ?? null };
  });

  app.patch<{ Params: { sessionId: string; itemId: string } }>(
    "/stocktakes/:sessionId/items/:itemId",
    async (request) => {
      const access = accessFor(request);
      const parsed = updateStocktakeItemRequestSchema.safeParse(request.body);
      if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stocktake item request");
      const body = parsed.data;
      const storageOperationId = operationStorageId(access.householdId, body.operationId);
      const hash = payloadHash({
        kind: "stocktake_item_update",
        sessionId: request.params.sessionId,
        itemId: request.params.itemId,
        action: body.action,
        ...(body.action === "count" ? { countedRemaining: body.countedRemaining } : {}),
        expectedState: body.expectedState,
        ...(body.expectedState === "counted" ? { expectedCountedRemaining: body.expectedCountedRemaining } : {}),
      });
      const result = await db.transaction(async (tx) => {
        await lockOperationKey(tx, storageOperationId);
        const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
        if (prior) return prior;

        const sessionResult = await tx.query<{
          id: string;
          state: "open" | "applied" | "cancelled";
        } & Record<string, unknown>>(
          `SELECT id, state
             FROM stocktake_sessions
            WHERE household_id=$1 AND client_session_id=$2
            FOR UPDATE`,
          [access.householdId, request.params.sessionId],
        );
        const session = sessionResult.rows[0];
        if (!session) throw apiError(404, `Stocktake ${request.params.sessionId} was not found`);
        if (session.state !== "open") throw apiError(409, "Applied stocktakes cannot be changed");

        const itemResult = await tx.query<{
          id: string;
          state: "unseen" | "counted" | "skipped";
          counted_quantity: number | string | null;
        } & Record<string, unknown>>(
          `SELECT id, state, counted_quantity
             FROM stocktake_items
            WHERE id=$1 AND session_id=$2`,
          [request.params.itemId, session.id],
        );
        const item = itemResult.rows[0];
        if (!item) throw apiError(404, `Stocktake item ${request.params.itemId} was not found`);
        const currentCountedRemaining = item.counted_quantity === null ? undefined : Number(item.counted_quantity);
        if (
          item.state !== body.expectedState
          || (body.expectedState === "counted" && currentCountedRemaining !== body.expectedCountedRemaining)
        ) {
          const current = item.state === "counted" ? `counted at ${currentCountedRemaining}` : item.state;
          const expected = body.expectedState === "counted" ? `counted at ${body.expectedCountedRemaining}` : body.expectedState;
          throw apiError(409, `Stocktake item changed from expected ${expected} to ${current}`);
        }

        const eventAt = body.eventAt ?? new Date().toISOString();
        await tx.query(
          `INSERT INTO operation_intents
            (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
           VALUES($1,$2,$3,'stocktake_item_update',$4,'started',$5)`,
          [storageOperationId, access.householdId, body.operationId, hash, eventAt],
        );

        if (body.action === "count") {
          await tx.query(
            `UPDATE stocktake_items
                SET state='counted', counted_quantity=$3, reviewed_by_member_id=$4, reviewed_at=$5
              WHERE id=$1 AND session_id=$2`,
            [request.params.itemId, session.id, body.countedRemaining, access.memberId, eventAt],
          );
        } else {
          await tx.query(
            `UPDATE stocktake_items
                SET state='skipped', counted_quantity=NULL, reviewed_by_member_id=$3, reviewed_at=$4
              WHERE id=$1 AND session_id=$2`,
            [request.params.itemId, session.id, access.memberId, eventAt],
          );
        }
        await tx.query("UPDATE stocktake_sessions SET updated_at=now() WHERE id=$1", [session.id]);
        const summary = {
          sessionId: request.params.sessionId,
          itemId: request.params.itemId,
          state: body.action === "count" ? "counted" : "skipped",
          ...(body.action === "count" ? { countedRemaining: body.countedRemaining } : {}),
        };
        await tx.query(
          `UPDATE operation_intents
              SET state='committed', result_json=$3::jsonb, updated_at=now()
            WHERE id=$1 AND household_id=$2`,
          [storageOperationId, access.householdId, JSON.stringify(summary)],
        );
        return summary;
      });
      return {
        result,
        stocktake: await loadStocktake(db, access.householdId, request.params.sessionId),
      };
    },
  );

  app.post<{ Params: { sessionId: string } }>("/stocktakes/:sessionId/cancel", async (request) => {
    const access = accessFor(request);
    await db.transaction(async (tx) => {
      const sessionResult = await tx.query<{
        id: string;
        state: "open" | "applied" | "cancelled";
      } & Record<string, unknown>>(
        `SELECT id, state
           FROM stocktake_sessions
          WHERE household_id=$1 AND client_session_id=$2
          FOR UPDATE`,
        [access.householdId, request.params.sessionId],
      );
      const session = sessionResult.rows[0];
      if (!session) throw apiError(404, `Stocktake ${request.params.sessionId} was not found`);
      if (session.state === "applied") throw apiError(409, "Applied stocktakes cannot be cancelled");
      if (session.state === "cancelled") return;
      await tx.query(
        "UPDATE stocktake_sessions SET state='cancelled', updated_at=now() WHERE id=$1",
        [session.id],
      );
    });
    return { stocktake: await loadStocktake(db, access.householdId, request.params.sessionId) };
  });

  app.post<{ Params: { sessionId: string } }>("/stocktakes/:sessionId/apply", async (request) => {
    const access = accessFor(request);
    const parsed = applyStocktakeRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stocktake apply request");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({ kind: "stocktake_apply", sessionId: request.params.sessionId });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const sessionResult = await tx.query<{
        id: string;
        state: "open" | "applied" | "cancelled";
      } & Record<string, unknown>>(
        `SELECT id, state
           FROM stocktake_sessions
          WHERE household_id=$1 AND client_session_id=$2
          FOR UPDATE`,
        [access.householdId, request.params.sessionId],
      );
      const session = sessionResult.rows[0];
      if (!session) throw apiError(404, `Stocktake ${request.params.sessionId} was not found`);
      if (session.state !== "open") throw apiError(409, "Stocktake has already been applied");

      const itemResult = await tx.query<{
        id: string;
        lot_id: string;
        expected_quantity: number | string;
        counted_quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
        remaining_quantity: number | string;
        current_unit: "piece" | "g" | "ml";
      } & Record<string, unknown>>(
        `SELECT i.id, i.lot_id, i.expected_quantity, i.counted_quantity, i.normalized_unit,
                l.remaining_quantity, l.normalized_unit AS current_unit
           FROM stocktake_items i
           JOIN stock_lots l ON l.id=i.lot_id AND l.household_id=$2
          WHERE i.session_id=$1 AND i.state='counted'
          ORDER BY i.id
          FOR UPDATE`,
        [session.id, access.householdId],
      );

      const conflicts = itemResult.rows.filter((item) =>
        item.current_unit !== item.normalized_unit
        || Number(item.remaining_quantity) !== Number(item.expected_quantity));
      if (conflicts.length > 0) {
        const details = conflicts
          .map((item) => `${item.lot_id} expected ${Number(item.expected_quantity)} ${item.normalized_unit}, current ${Number(item.remaining_quantity)} ${item.current_unit}`)
          .join("; ");
        throw apiError(409, `Stocktake snapshot is stale: ${details}`);
      }

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'stocktake_apply',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );

      const corrections: Array<{
        movementId: string;
        lotId: string;
        previousRemaining: number;
        remaining: number;
        unit: "piece" | "g" | "ml";
      }> = [];
      for (const [index, item] of itemResult.rows.entries()) {
        const previousRemaining = Number(item.expected_quantity);
        const correctedRemaining = Number(item.counted_quantity);
        if (correctedRemaining === previousRemaining) continue;
        const delta = correctedRemaining - previousRemaining;
        await tx.query(
          `UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2`,
          [item.lot_id, access.householdId, correctedRemaining],
        );
        const movementId = `${storageOperationId}:movement:${index + 1}`;
        await tx.query(
          `INSERT INTO stock_movements
            (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
           VALUES($1,$2,$3,'correction',$4,$5,$6,$7,$8::jsonb)`,
          [
            movementId,
            access.householdId,
            storageOperationId,
            item.lot_id,
            Math.abs(delta),
            item.normalized_unit,
            eventAt,
            JSON.stringify({
              delta,
              previousRemaining,
              correctedRemaining,
              stocktakeSessionId: request.params.sessionId,
              stocktakeItemId: item.id,
            }),
          ],
        );
        corrections.push({
          movementId,
          lotId: item.lot_id,
          previousRemaining,
          remaining: correctedRemaining,
          unit: item.normalized_unit,
        });
      }

      const summary = { sessionId: request.params.sessionId, corrections };
      await tx.query(
        `UPDATE stocktake_sessions
            SET state='applied', updated_at=now(), applied_by_member_id=$2, applied_at=now(), apply_operation_id=$3
          WHERE id=$1`,
        [session.id, access.memberId, storageOperationId],
      );
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });

    return {
      result,
      stocktake: await loadStocktake(db, access.householdId, request.params.sessionId),
      pantry: await loadPantry(db, access.householdId),
    };
  });

}
