import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  correctStockRequestSchema,
  relocateLotRequestSchema,
  stockActionRequestSchema,
  undoMovementRequestSchema,
} from "@groceries/contracts";
import { operationStorageId, type AccessContext } from "../../household/accessContext.js";
import type { Database, DatabaseSession } from "../../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../../operationIntents.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };
type PantryLoader = (db: DatabaseSession, householdId: string) => Promise<unknown>;
type JsonValue = <T>(value: T | string | null) => T | undefined;
type JsonObject = Record<string, unknown>;

interface StockMovementRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  jsonValue: JsonValue;
  loadPantry: PantryLoader;
}

export function registerStockMovementRoutes(
  app: FastifyInstance,
  { db, accessFor, apiError, jsonValue, loadPantry }: StockMovementRouteDependencies,
): void {
  app.post<{ Params: { lotId: string } }>("/lots/:lotId/relocate", async (request) => {
    const access = accessFor(request);
    const parsed = relocateLotRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid lot relocation request");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: "transfer", lotId: request.params.lotId,
      expectedRemaining: body.expectedRemaining,
      expectedLocation: body.expectedLocation,
      location: body.location,
    });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{
        remaining_quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
        location: string | null;
      } & Record<string, unknown>>(
        `SELECT remaining_quantity, normalized_unit, location FROM stock_lots
          WHERE id=$1 AND household_id=$2 FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      const lot = lotResult.rows[0];
      if (!lot) throw apiError(404, `Lot ${request.params.lotId} was not found`);
      const remaining = Number(lot.remaining_quantity);
      if (remaining !== body.expectedRemaining || lot.location !== body.expectedLocation) {
        throw apiError(409, "Lot quantity or location changed; refresh the pantry before moving it");
      }
      if (lot.location === body.location) throw apiError(400, "Lot is already at that location");

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'transfer',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      await tx.query(`UPDATE stock_lots SET location=$3 WHERE id=$1 AND household_id=$2`,
        [request.params.lotId, access.householdId, body.location]);
      const movementId = `${storageOperationId}:movement`;
      await tx.query(
        `INSERT INTO stock_movements
          (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
         VALUES($1,$2,$3,'transfer',$4,$5,$6,$7,$8::jsonb)`,
        [movementId, access.householdId, storageOperationId, request.params.lotId,
          remaining, lot.normalized_unit, eventAt,
          JSON.stringify({ fromLocation: lot.location, toLocation: body.location })],
      );
      const summary = {
        movementId, lotId: request.params.lotId, remaining,
        unit: lot.normalized_unit, location: body.location, previousLocation: lot.location,
        kind: "transfer",
      };
      await tx.query(
        `UPDATE operation_intents SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { lotId: string } }>("/lots/:lotId/action", async (request) => {
    const access = accessFor(request);
    const parsed = stockActionRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stock action request");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: body.kind,
      lotId: request.params.lotId,
      ...(body.expectedRemaining !== undefined ? { expectedRemaining: body.expectedRemaining } : {}),
      quantity: body.quantity,
      unit: body.unit,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
      ...(body.approximate !== undefined ? { approximate: body.approximate } : {}),
    });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{
        remaining_quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
      } & Record<string, unknown>>(
        `SELECT remaining_quantity, normalized_unit
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      const lot = lotResult.rows[0];
      if (!lot) throw apiError(404, `Lot ${request.params.lotId} was not found`);
      const remaining = Number(lot.remaining_quantity);
      if (lot.normalized_unit !== body.unit) throw apiError(400, `Lot uses ${lot.normalized_unit}, not ${body.unit}`);
      if (body.expectedRemaining !== undefined && remaining !== body.expectedRemaining) {
        throw apiError(409, `Lot changed from expected ${body.expectedRemaining} to ${remaining} ${body.unit}`);
      }
      if (body.quantity > remaining) throw apiError(409, `Requested ${body.quantity} exceeds remaining ${remaining}`);

      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,$4,$5,'started',$6)`,
        [storageOperationId, access.householdId, body.operationId, body.kind, hash, eventAt],
      );
      const nextRemaining = remaining - body.quantity;
      await tx.query(
        `UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2`,
        [request.params.lotId, access.householdId, nextRemaining],
      );
      const movementId = `${storageOperationId}:movement`;
      await tx.query(
        `INSERT INTO stock_movements
          (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
        [movementId, access.householdId, storageOperationId, body.kind, request.params.lotId, body.quantity, body.unit, eventAt,
          JSON.stringify({
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
            ...(body.approximate !== undefined ? { approximate: body.approximate } : {}),
          })],
      );
      const summary = { movementId, lotId: request.params.lotId, remaining: nextRemaining, unit: body.unit, kind: body.kind };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { lotId: string } }>("/lots/:lotId/correct", async (request) => {
    const access = accessFor(request);
    const parsed = correctStockRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid stock correction request");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({
      kind: "correction",
      lotId: request.params.lotId,
      expectedRemaining: body.expectedRemaining,
      correctedRemaining: body.correctedRemaining,
      unit: body.unit,
    });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const lotResult = await tx.query<{
        remaining_quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
      } & Record<string, unknown>>(
        `SELECT remaining_quantity, normalized_unit
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.lotId, access.householdId],
      );
      const lot = lotResult.rows[0];
      if (!lot) throw apiError(404, `Lot ${request.params.lotId} was not found`);
      if (lot.normalized_unit !== body.unit) throw apiError(400, `Lot uses ${lot.normalized_unit}, not ${body.unit}`);

      const remaining = Number(lot.remaining_quantity);
      if (remaining !== body.expectedRemaining) {
        throw apiError(409, `Lot changed from expected ${body.expectedRemaining} to ${remaining} ${body.unit}`);
      }
      if (body.correctedRemaining === remaining) {
        throw apiError(400, "Corrected remaining quantity must differ from the current quantity");
      }

      const delta = body.correctedRemaining - remaining;
      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'correction',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      await tx.query(
        `UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2`,
        [request.params.lotId, access.householdId, body.correctedRemaining],
      );
      const movementId = `${storageOperationId}:movement`;
      await tx.query(
        `INSERT INTO stock_movements
          (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
         VALUES($1,$2,$3,'correction',$4,$5,$6,$7,$8::jsonb)`,
        [
          movementId,
          access.householdId,
          storageOperationId,
          request.params.lotId,
          Math.abs(delta),
          body.unit,
          eventAt,
          JSON.stringify({ delta, previousRemaining: remaining, correctedRemaining: body.correctedRemaining }),
        ],
      );
      const summary = {
        movementId,
        lotId: request.params.lotId,
        previousRemaining: remaining,
        remaining: body.correctedRemaining,
        unit: body.unit,
        kind: "correction",
      };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });

  app.post<{ Params: { movementId: string } }>("/movements/:movementId/undo", async (request) => {
    const access = accessFor(request);
    const parsed = undoMovementRequestSchema.safeParse(request.body);
    if (!parsed.success) throw apiError(400, parsed.error.issues[0]?.message ?? "Invalid movement undo request");
    const body = parsed.data;
    const storageOperationId = operationStorageId(access.householdId, body.operationId);
    const hash = payloadHash({ kind: "undo", movementId: request.params.movementId });
    const result = await db.transaction(async (tx) => {
      await lockOperationKey(tx, storageOperationId);
      const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
      if (prior) return prior;

      const movementResult = await tx.query<{
        id: string;
        kind: string;
        lot_id: string;
        quantity: number | string;
        normalized_unit: "piece" | "g" | "ml";
        metadata: JsonObject | string | null;
      } & Record<string, unknown>>(
        `SELECT id, kind, lot_id, quantity, normalized_unit, metadata
           FROM stock_movements
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [request.params.movementId, access.householdId],
      );
      const movement = movementResult.rows[0];
      if (!movement) throw apiError(404, `Movement ${request.params.movementId} was not found`);
      if (movement.kind !== "consume" && movement.kind !== "discard" && movement.kind !== "correction") {
        throw apiError(409, `Movement ${movement.id} cannot be undone by this P1 flow`);
      }
      const reversal = await tx.query<{ id: string } & Record<string, unknown>>(
        `SELECT id
           FROM stock_movements
          WHERE reverses_movement_id=$1 AND household_id=$2`,
        [movement.id, access.householdId],
      );
      if (reversal.rows[0]) throw apiError(409, `Movement ${movement.id} is already reversed`);
      const linkedPreparation = await tx.query<{ preparation_id: string } & Record<string, unknown>>(
        `SELECT input.preparation_id
           FROM recipe_preparation_inputs input
           JOIN recipe_preparations preparation ON preparation.id=input.preparation_id
          WHERE input.movement_id=$1 AND preparation.household_id=$2
          LIMIT 1`,
        [movement.id, access.householdId],
      );
      if (linkedPreparation.rows[0]) {
        throw apiError(
          409,
          `Movement ${movement.id} is linked to preparation ${linkedPreparation.rows[0].preparation_id} and cannot be undone`,
        );
      }

      const lotResult = await tx.query<{ remaining_quantity: number | string } & Record<string, unknown>>(
        `SELECT remaining_quantity
           FROM stock_lots
          WHERE id=$1 AND household_id=$2
          FOR UPDATE`,
        [movement.lot_id, access.householdId],
      );
      const lot = lotResult.rows[0];
      if (!lot) throw apiError(404, `Lot ${movement.lot_id} was not found`);
      const movementQuantity = Number(movement.quantity);
      const movementMetadata = jsonValue<JsonObject>(movement.metadata) ?? {};
      const preparationId = typeof movementMetadata.preparationId === "string"
        ? movementMetadata.preparationId
        : undefined;
      if (movementMetadata.reason === "prepared_dish_meal" && preparationId) {
        const activeClosure = await tx.query<{ id: string } & Record<string, unknown>>(
          `SELECT id
             FROM recipe_preparation_closures
            WHERE household_id=$1 AND preparation_id=$2 AND reversal_movement_id IS NULL
            LIMIT 1`,
          [access.householdId, preparationId],
        );
        if (activeClosure.rows[0]) {
          throw apiError(409, "Undo the prepared dish closure before undoing an earlier meal");
        }
      }
      if (movementMetadata.reason === "prepared_dish_close" && Number(lot.remaining_quantity) !== 0) {
        throw apiError(409, "Prepared dish stock changed after closure; reconcile the later movement before undoing closure");
      }
      const correctionDelta = movement.kind === "correction" ? Number(movementMetadata.delta) : undefined;
      if (movement.kind === "correction" && (!Number.isFinite(correctionDelta) || correctionDelta === 0)) {
        throw apiError(409, `Correction movement ${movement.id} does not contain a reversible delta`);
      }
      const reversalDelta = movement.kind === "correction" ? -correctionDelta! : movementQuantity;
      const restored = Number(lot.remaining_quantity) + reversalDelta;
      if (restored < 0) {
        throw apiError(409, `Movement ${movement.id} cannot be undone because the lot changed afterward`);
      }
      const eventAt = body.eventAt ?? new Date().toISOString();
      await tx.query(
        `INSERT INTO operation_intents
          (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
         VALUES($1,$2,$3,'undo_movement',$4,'started',$5)`,
        [storageOperationId, access.householdId, body.operationId, hash, eventAt],
      );
      await tx.query(
        `UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2`,
        [movement.lot_id, access.householdId, restored],
      );
      const reversalId = `${storageOperationId}:movement`;
      await tx.query(
        `INSERT INTO stock_movements
          (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, reverses_movement_id, metadata)
         VALUES($1,$2,$3,'reversal',$4,$5,$6,$7,$8,$9::jsonb)`,
        [
          reversalId,
          access.householdId,
          storageOperationId,
          movement.lot_id,
          movement.quantity,
          movement.normalized_unit,
          eventAt,
          movement.id,
          JSON.stringify({ delta: reversalDelta }),
        ],
      );
      await tx.query(
        `UPDATE recipe_meals
            SET reversal_movement_id=$3
          WHERE household_id=$1 AND movement_id=$2 AND reversal_movement_id IS NULL`,
        [access.householdId, movement.id, reversalId],
      );
      await tx.query(
        `UPDATE recipe_preparation_closures
            SET reversal_movement_id=$3
          WHERE household_id=$1 AND movement_id=$2 AND reversal_movement_id IS NULL`,
        [access.householdId, movement.id, reversalId],
      );
      const summary = { movementId: reversalId, reversesMovementId: movement.id, lotId: movement.lot_id, remaining: restored };
      await tx.query(
        `UPDATE operation_intents
            SET state='committed', result_json=$3::jsonb, updated_at=now()
          WHERE id=$1 AND household_id=$2`,
        [storageOperationId, access.householdId, JSON.stringify(summary)],
      );
      return summary;
    });
    return { result, pantry: await loadPantry(db, access.householdId) };
  });
}
