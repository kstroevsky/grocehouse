import type {
  PreparedDishCloseRequest,
  PreparedDishEatRequest,
  PreparedDishFreezeRequest,
} from "@groceries/contracts";
import type { AccessContext } from "../household/accessContext.js";
import { operationStorageId } from "../household/accessContext.js";
import type { Database, DatabaseSession } from "../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../operationIntents.js";
import { scalePreparationEvidence, type PreparationEvidenceSnapshot } from "./preparationEvidence.js";

type StockUnit = "piece" | "g" | "ml";
type ConversionStatus = "exact" | "estimated" | "incomplete";
type JsonObject = Record<string, unknown>;

const EPSILON = 1e-9;

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function jsonValue<T>(value: T | string): T {
  if (typeof value !== "string") return value;
  return JSON.parse(value) as T;
}

interface PreparedDishRow extends Record<string, unknown> {
  id: string;
  recipe_id: string;
  recipe_version: number | string;
  recipe_name: string;
  servings: number | string;
  status: ConversionStatus;
  overrides_json: unknown[] | string;
  output_product_id: string;
  output_product_name: string;
  output_lot_id: string;
  output_quantity: number | string;
  output_unit: StockUnit;
  remaining_quantity: number | string;
  location: string | null;
  prepared_at: string | Date;
  cursor_prepared_at: string;
  prepared_by_member_id: string;
  meal_quantity: number | string;
  explicitly_closed: boolean;
  cost_json: PreparationEvidenceSnapshot["cost"] | string | null;
  nutrition_json: PreparationEvidenceSnapshot["nutrition"] | string | null;
}

export interface PreparedDishPageOptions {
  state: "active" | "completed";
  limit?: number;
  search?: string;
  before?: { preparedAt: string; preparationId: string };
}

export interface PreparedDishSummary {
  preparationId: string;
  recipeId: string;
  recipeVersion: number;
  recipeName: string;
  servings: number;
  status: ConversionStatus;
  overrides: unknown[];
  outputProductId: string;
  outputProductName: string;
  outputLotId: string;
  outputQuantity: number;
  unit: StockUnit;
  remaining: number;
  eaten: number;
  location?: string;
  preparedAt: string;
  preparedByMemberId: string;
  active: boolean;
  explicitlyClosed: boolean;
  evidence?: PreparationEvidenceSnapshot;
  eatenEvidence?: Pick<PreparationEvidenceSnapshot, "cost" | "nutrition">;
}

export interface PreparedDishDetail extends PreparedDishSummary {
  formerMembers?: Array<{ memberId: string; displayName: string }>;
  inputs: Array<{
    position: number;
    ingredientPath: string[];
    lotId: string;
    movementId: string;
    quantity: number;
    unit: StockUnit;
    convertedQuantity: number;
    convertedUnit: string;
    conversionStatus: "exact" | "estimated";
    conversionPath: unknown[];
  }>;
  meals: Array<{
    mealId: string;
    movementId: string;
    quantity: number;
    unit: StockUnit;
    eatenAt: string;
    memberId: string;
    recordedByMemberId: string;
    reversed: boolean;
    reversalMovementId?: string;
    evidence?: Pick<PreparationEvidenceSnapshot, "cost" | "nutrition">;
  }>;
  closures: Array<{
    closureId: string;
    movementId: string;
    discardedQuantity: number;
    unit: StockUnit;
    closedAt: string;
    closedByMemberId: string;
    reversed: boolean;
    reversalMovementId?: string;
  }>;
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapPreparedDish(row: PreparedDishRow): PreparedDishSummary {
  const remaining = Number(row.remaining_quantity);
  const cost = row.cost_json ? jsonValue<PreparationEvidenceSnapshot["cost"]>(row.cost_json) : undefined;
  const nutrition = row.nutrition_json ? jsonValue<PreparationEvidenceSnapshot["nutrition"]>(row.nutrition_json) : undefined;
  const evidence = cost && nutrition ? { cost, nutrition } : undefined;
  const eaten = Number(row.meal_quantity);
  return {
    preparationId: row.id,
    recipeId: row.recipe_id,
    recipeVersion: Number(row.recipe_version),
    recipeName: row.recipe_name,
    servings: Number(row.servings),
    status: row.status,
    overrides: jsonValue<unknown[]>(row.overrides_json),
    outputProductId: row.output_product_id,
    outputProductName: row.output_product_name,
    outputLotId: row.output_lot_id,
    outputQuantity: Number(row.output_quantity),
    unit: row.output_unit,
    remaining,
    eaten,
    ...(row.location ? { location: row.location } : {}),
    preparedAt: iso(row.prepared_at),
    preparedByMemberId: row.prepared_by_member_id,
    active: remaining > EPSILON,
    explicitlyClosed: row.explicitly_closed,
    ...(evidence ? {
      evidence,
      eatenEvidence: scalePreparationEvidence(evidence, eaten / Number(row.output_quantity)),
    } : {}),
  };
}

async function queryPreparedDishes(
  db: DatabaseSession,
  householdId: string,
  preparationId?: string,
  page?: PreparedDishPageOptions,
): Promise<Array<{ summary: PreparedDishSummary; cursorPreparedAt: string }>> {
  const result = await db.query<PreparedDishRow>(
    `SELECT preparation.id,
            preparation.recipe_id,
            preparation.recipe_version,
            recipe.name AS recipe_name,
            preparation.servings,
            preparation.status,
            preparation.overrides_json,
            preparation.output_product_id,
            product.display_name AS output_product_name,
            preparation.output_lot_id,
            preparation.output_quantity,
            preparation.output_unit,
            lot.remaining_quantity,
            lot.location,
            preparation.prepared_at,
            to_char(preparation.prepared_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_prepared_at,
            preparation.prepared_by_member_id,
            COALESCE((
              SELECT SUM(meal.quantity)
                FROM recipe_meals meal
               WHERE meal.preparation_id=preparation.id
                 AND meal.reversal_movement_id IS NULL
            ), 0) AS meal_quantity,
            EXISTS(
              SELECT 1
                FROM recipe_preparation_closures closure
               WHERE closure.preparation_id=preparation.id
                 AND closure.reversal_movement_id IS NULL
            ) AS explicitly_closed,
            evidence.cost_json,
            evidence.nutrition_json
       FROM recipe_preparations preparation
       JOIN recipe_versions recipe
         ON recipe.household_id=preparation.household_id
        AND recipe.id=preparation.recipe_id
        AND recipe.version=preparation.recipe_version
       JOIN products product ON product.id=preparation.output_product_id
       JOIN stock_lots lot ON lot.id=preparation.output_lot_id AND lot.household_id=preparation.household_id
       LEFT JOIN recipe_preparation_evidence evidence
         ON evidence.preparation_id=preparation.id
      WHERE preparation.household_id=$1
        AND ($2::text IS NULL OR preparation.id=$2)
        AND ($3::text IS NULL
          OR ($3::text='active' AND lot.remaining_quantity > 0.000000001)
          OR ($3::text='completed' AND lot.remaining_quantity <= 0.000000001))
        AND ($4::timestamptz IS NULL
          OR preparation.prepared_at < $4::timestamptz
          OR (preparation.prepared_at = $4::timestamptz AND preparation.id < $5::text))
        AND ($7::text IS NULL
          OR STRPOS(LOWER(product.display_name), LOWER($7::text)) > 0
          OR STRPOS(LOWER(recipe.name), LOWER($7::text)) > 0)
      ORDER BY preparation.prepared_at DESC, preparation.id DESC
      LIMIT $6::integer`,
    [
      householdId,
      preparationId ?? null,
      page?.state ?? null,
      page?.before?.preparedAt ?? null,
      page?.before?.preparationId ?? null,
      page?.limit === undefined ? null : page.limit + 1,
      page?.search ?? null,
    ],
  );
  return result.rows.map((row) => ({
    summary: mapPreparedDish(row),
    cursorPreparedAt: row.cursor_prepared_at,
  }));
}

export async function listPreparedDishes(db: DatabaseSession, householdId: string): Promise<PreparedDishSummary[]> {
  return (await queryPreparedDishes(db, householdId)).map((row) => row.summary);
}

export async function listPreparedDishPage(
  db: DatabaseSession,
  householdId: string,
  options: PreparedDishPageOptions,
): Promise<{ preparations: PreparedDishSummary[]; nextCursor: string | null }> {
  const rows = await queryPreparedDishes(db, householdId, undefined, options);
  if (options.limit === undefined || rows.length <= options.limit) {
    return { preparations: rows.map((row) => row.summary), nextCursor: null };
  }
  const page = rows.slice(0, options.limit);
  const last = page[page.length - 1]!;
  return {
    preparations: page.map((row) => row.summary),
    nextCursor: JSON.stringify([last.cursorPreparedAt, last.summary.preparationId]),
  };
}

export async function loadPreparedDish(
  db: DatabaseSession,
  householdId: string,
  preparationId: string,
): Promise<PreparedDishDetail | undefined> {
  const summary = (await queryPreparedDishes(db, householdId, preparationId))[0]?.summary;
  if (!summary) return undefined;

  const [inputs, meals, closures, former] = await Promise.all([
    db.query<{
      position: number | string;
      ingredient_path: string[] | string;
      lot_id: string;
      movement_id: string;
      quantity: number | string;
      unit: StockUnit;
      converted_quantity: number | string;
      converted_unit: string;
      conversion_status: "exact" | "estimated";
      conversion_path: unknown[] | string;
    } & Record<string, unknown>>(
      `SELECT position, ingredient_path, lot_id, movement_id, quantity, unit,
              converted_quantity, converted_unit, conversion_status, conversion_path
         FROM recipe_preparation_inputs
        WHERE preparation_id=$1
        ORDER BY position`,
      [preparationId],
    ),
    db.query<{
      id: string;
      movement_id: string;
      quantity: number | string;
      unit: StockUnit;
      eaten_at: string | Date;
      member_id: string;
      recorded_by_member_id: string;
      reversal_movement_id: string | null;
    } & Record<string, unknown>>(
      `SELECT id, movement_id, quantity, unit, eaten_at, member_id, recorded_by_member_id, reversal_movement_id
         FROM recipe_meals
        WHERE household_id=$1 AND preparation_id=$2
        ORDER BY eaten_at, id`,
      [householdId, preparationId],
    ),
    db.query<{
      id: string;
      movement_id: string;
      discarded_quantity: number | string;
      unit: StockUnit;
      closed_at: string | Date;
      closed_by_member_id: string;
      reversal_movement_id: string | null;
    } & Record<string, unknown>>(
      `SELECT id, movement_id, discarded_quantity, unit, closed_at, closed_by_member_id, reversal_movement_id
         FROM recipe_preparation_closures
        WHERE household_id=$1 AND preparation_id=$2
        ORDER BY closed_at, id`,
      [householdId, preparationId],
    ),
    db.query<{ memberId: string; displayName: string }>(
      `SELECT d.member_id AS "memberId", m.display_name AS "displayName"
         FROM household_departures d JOIN members m ON m.id=d.member_id
        WHERE d.household_id=$1 AND (
          EXISTS (SELECT 1 FROM recipe_meals r WHERE r.household_id=$1 AND r.preparation_id=$2
                   AND d.member_id IN (r.member_id, r.recorded_by_member_id))
          OR EXISTS (SELECT 1 FROM recipe_preparation_closures c WHERE c.household_id=$1
                      AND c.preparation_id=$2 AND c.closed_by_member_id=d.member_id))
        ORDER BY d.member_id`,
      [householdId, preparationId],
    ),
  ]);

  return {
    ...summary,
    ...(former.rows.length ? { formerMembers: former.rows } : {}),
    inputs: inputs.rows.map((row) => ({
      position: Number(row.position),
      ingredientPath: jsonValue<string[]>(row.ingredient_path),
      lotId: row.lot_id,
      movementId: row.movement_id,
      quantity: Number(row.quantity),
      unit: row.unit,
      convertedQuantity: Number(row.converted_quantity),
      convertedUnit: row.converted_unit,
      conversionStatus: row.conversion_status,
      conversionPath: jsonValue<unknown[]>(row.conversion_path),
    })),
    meals: meals.rows.map((row) => {
      const quantity = Number(row.quantity);
      return {
        mealId: row.id,
        movementId: row.movement_id,
        quantity,
        unit: row.unit,
        eatenAt: iso(row.eaten_at),
        memberId: row.member_id,
        recordedByMemberId: row.recorded_by_member_id,
        reversed: row.reversal_movement_id !== null,
        ...(row.reversal_movement_id ? { reversalMovementId: row.reversal_movement_id } : {}),
        ...(summary.evidence
          ? { evidence: scalePreparationEvidence(summary.evidence, quantity / summary.outputQuantity) }
          : {}),
      };
    }),
    closures: closures.rows.map((row) => ({
      closureId: row.id,
      movementId: row.movement_id,
      discardedQuantity: Number(row.discarded_quantity),
      unit: row.unit,
      closedAt: iso(row.closed_at),
      closedByMemberId: row.closed_by_member_id,
      reversed: row.reversal_movement_id !== null,
      ...(row.reversal_movement_id ? { reversalMovementId: row.reversal_movement_id } : {}),
    })),
  };
}

interface LockedPreparedDish extends Record<string, unknown> {
  output_lot_id: string;
  remaining_quantity: number | string;
  normalized_unit: StockUnit;
  location: string | null;
}

async function lockPreparedDish(
  db: DatabaseSession,
  householdId: string,
  preparationId: string,
): Promise<LockedPreparedDish> {
  const result = await db.query<LockedPreparedDish>(
    `SELECT preparation.output_lot_id, lot.remaining_quantity, lot.normalized_unit, lot.location
       FROM recipe_preparations preparation
       JOIN stock_lots lot
         ON lot.id=preparation.output_lot_id
        AND lot.household_id=preparation.household_id
      WHERE preparation.id=$1 AND preparation.household_id=$2
      FOR UPDATE OF preparation, lot`,
    [preparationId, householdId],
  );
  const row = result.rows[0];
  if (!row) throw apiError(404, `Preparation ${preparationId} was not found`);
  return row;
}

async function requireHouseholdMember(db: DatabaseSession, householdId: string, memberId: string): Promise<void> {
  const membership = await db.query<{ member_id: string } & Record<string, unknown>>(
    "SELECT member_id FROM active_household_memberships WHERE household_id=$1 AND member_id=$2",
    [householdId, memberId],
  );
  if (!membership.rows[0]) throw apiError(404, `Household member ${memberId} was not found`);
}

export interface PreparedDishEatResult extends JsonObject {
  mealId: string;
  preparationId: string;
  movementId: string;
  lotId: string;
  quantity: number;
  unit: StockUnit;
  remaining: number;
  eatenAt: string;
  memberId: string;
  recordedByMemberId: string;
}

export async function eatPreparedDish(
  db: Database,
  access: AccessContext,
  preparationId: string,
  body: PreparedDishEatRequest,
): Promise<PreparedDishEatResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const assignedMemberId = body.memberId ?? access.memberId;
  const hash = payloadHash({
    kind: "prepared_dish_eat",
    preparationId,
    expectedRemaining: body.expectedRemaining,
    quantity: body.quantity,
    unit: body.unit,
    memberId: assignedMemberId,
    eventAt: body.eventAt ?? null,
  });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as PreparedDishEatResult;

    const preparedDish = await lockPreparedDish(tx, access.householdId, preparationId);
    const remaining = Number(preparedDish.remaining_quantity);
    if (preparedDish.normalized_unit !== body.unit) {
      throw apiError(400, `Prepared dish uses ${preparedDish.normalized_unit}, not ${body.unit}`);
    }
    if (Math.abs(remaining - body.expectedRemaining) > EPSILON) {
      throw apiError(409, `Prepared dish changed from expected ${body.expectedRemaining} to ${remaining} ${body.unit}`);
    }
    if (body.quantity - remaining > EPSILON) {
      throw apiError(409, `Requested ${body.quantity} exceeds remaining ${remaining}`);
    }
    await requireHouseholdMember(tx, access.householdId, assignedMemberId);

    const eatenAt = body.eventAt ?? new Date().toISOString();
    const nextRemaining = remaining - body.quantity;
    const mealId = `${storageOperationId}:meal`;
    const movementId = `${storageOperationId}:movement`;

    await tx.query(
      `INSERT INTO operation_intents
        (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
       VALUES($1,$2,$3,'prepared_dish_eat',$4,'started',$5)`,
      [storageOperationId, access.householdId, body.operationId, hash, eatenAt],
    );
    await tx.query(
      "UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2",
      [preparedDish.output_lot_id, access.householdId, nextRemaining],
    );
    await tx.query(
      `INSERT INTO stock_movements
        (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
       VALUES($1,$2,$3,'consume',$4,$5,$6,$7,$8::jsonb)`,
      [
        movementId,
        access.householdId,
        storageOperationId,
        preparedDish.output_lot_id,
        body.quantity,
        body.unit,
        eatenAt,
        JSON.stringify({ preparationId, mealId, memberId: assignedMemberId, reason: "prepared_dish_meal" }),
      ],
    );
    await tx.query(
      `INSERT INTO recipe_meals
        (id, household_id, operation_id, preparation_id, lot_id, movement_id,
         quantity, unit, eaten_at, member_id, recorded_by_member_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        mealId,
        access.householdId,
        storageOperationId,
        preparationId,
        preparedDish.output_lot_id,
        movementId,
        body.quantity,
        body.unit,
        eatenAt,
        assignedMemberId,
        access.memberId,
      ],
    );

    const result: PreparedDishEatResult = {
      mealId,
      preparationId,
      movementId,
      lotId: preparedDish.output_lot_id,
      quantity: body.quantity,
      unit: body.unit,
      remaining: nextRemaining,
      eatenAt,
      memberId: assignedMemberId,
      recordedByMemberId: access.memberId,
    };
    await tx.query(
      `UPDATE operation_intents
          SET state='committed', result_json=$3::jsonb, updated_at=now()
        WHERE id=$1 AND household_id=$2`,
      [storageOperationId, access.householdId, JSON.stringify(result)],
    );
    return result;
  });
}

export interface PreparedDishFreezeResult extends JsonObject {
  preparationId: string;
  lotId: string;
  remaining: number;
  unit: StockUnit;
  location: "freezer";
  frozenAt: string;
  frozenByMemberId: string;
}

export async function freezePreparedDish(
  db: Database,
  access: AccessContext,
  preparationId: string,
  body: PreparedDishFreezeRequest,
): Promise<PreparedDishFreezeResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({
    kind: "prepared_dish_freeze",
    preparationId,
    expectedRemaining: body.expectedRemaining,
    eventAt: body.eventAt ?? null,
  });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as PreparedDishFreezeResult;

    const preparedDish = await lockPreparedDish(tx, access.householdId, preparationId);
    const remaining = Number(preparedDish.remaining_quantity);
    if (Math.abs(remaining - body.expectedRemaining) > EPSILON) {
      throw apiError(
        409,
        `Prepared dish changed from expected ${body.expectedRemaining} to ${remaining} ${preparedDish.normalized_unit}`,
      );
    }
    if (remaining <= EPSILON) throw apiError(409, `Preparation ${preparationId} has no remaining food to freeze`);
    if (preparedDish.location === "freezer") {
      throw apiError(409, `Preparation ${preparationId} is already frozen`);
    }

    const frozenAt = body.eventAt ?? new Date().toISOString();
    await tx.query(
      `INSERT INTO operation_intents
        (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
       VALUES($1,$2,$3,'prepared_dish_freeze',$4,'started',$5)`,
      [storageOperationId, access.householdId, body.operationId, hash, frozenAt],
    );
    await tx.query(
      "UPDATE stock_lots SET location='freezer' WHERE id=$1 AND household_id=$2",
      [preparedDish.output_lot_id, access.householdId],
    );

    const result: PreparedDishFreezeResult = {
      preparationId,
      lotId: preparedDish.output_lot_id,
      remaining,
      unit: preparedDish.normalized_unit,
      location: "freezer",
      frozenAt,
      frozenByMemberId: access.memberId,
    };
    await tx.query(
      `UPDATE operation_intents
          SET state='committed', result_json=$3::jsonb, updated_at=now()
        WHERE id=$1 AND household_id=$2`,
      [storageOperationId, access.householdId, JSON.stringify(result)],
    );
    return result;
  });
}

export interface PreparedDishCloseResult extends JsonObject {
  closureId: string;
  preparationId: string;
  movementId: string;
  lotId: string;
  discardedQuantity: number;
  unit: StockUnit;
  remaining: 0;
  closedAt: string;
  closedByMemberId: string;
}

export async function closePreparedDish(
  db: Database,
  access: AccessContext,
  preparationId: string,
  body: PreparedDishCloseRequest,
): Promise<PreparedDishCloseResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({
    kind: "prepared_dish_close",
    preparationId,
    expectedRemaining: body.expectedRemaining,
    eventAt: body.eventAt ?? null,
  });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as PreparedDishCloseResult;

    const preparedDish = await lockPreparedDish(tx, access.householdId, preparationId);
    const remaining = Number(preparedDish.remaining_quantity);
    if (Math.abs(remaining - body.expectedRemaining) > EPSILON) {
      throw apiError(
        409,
        `Prepared dish changed from expected ${body.expectedRemaining} to ${remaining} ${preparedDish.normalized_unit}`,
      );
    }
    if (remaining <= EPSILON) throw apiError(409, `Preparation ${preparationId} has no remaining food to close`);

    const existingClosure = await tx.query<{ id: string } & Record<string, unknown>>(
      `SELECT id
         FROM recipe_preparation_closures
        WHERE preparation_id=$1 AND household_id=$2 AND reversal_movement_id IS NULL
        LIMIT 1`,
      [preparationId, access.householdId],
    );
    if (existingClosure.rows[0]) throw apiError(409, `Preparation ${preparationId} is already closed`);

    const closedAt = body.eventAt ?? new Date().toISOString();
    const closureId = `${storageOperationId}:closure`;
    const movementId = `${storageOperationId}:movement`;

    await tx.query(
      `INSERT INTO operation_intents
        (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
       VALUES($1,$2,$3,'prepared_dish_close',$4,'started',$5)`,
      [storageOperationId, access.householdId, body.operationId, hash, closedAt],
    );
    await tx.query(
      "UPDATE stock_lots SET remaining_quantity=0 WHERE id=$1 AND household_id=$2",
      [preparedDish.output_lot_id, access.householdId],
    );
    await tx.query(
      `INSERT INTO stock_movements
        (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
       VALUES($1,$2,$3,'discard',$4,$5,$6,$7,$8::jsonb)`,
      [
        movementId,
        access.householdId,
        storageOperationId,
        preparedDish.output_lot_id,
        remaining,
        preparedDish.normalized_unit,
        closedAt,
        JSON.stringify({ preparationId, closureId, reason: "prepared_dish_close" }),
      ],
    );
    await tx.query(
      `INSERT INTO recipe_preparation_closures
        (id, household_id, operation_id, preparation_id, lot_id, movement_id,
         discarded_quantity, unit, closed_at, closed_by_member_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        closureId,
        access.householdId,
        storageOperationId,
        preparationId,
        preparedDish.output_lot_id,
        movementId,
        remaining,
        preparedDish.normalized_unit,
        closedAt,
        access.memberId,
      ],
    );

    const result: PreparedDishCloseResult = {
      closureId,
      preparationId,
      movementId,
      lotId: preparedDish.output_lot_id,
      discardedQuantity: remaining,
      unit: preparedDish.normalized_unit,
      remaining: 0,
      closedAt,
      closedByMemberId: access.memberId,
    };
    await tx.query(
      `UPDATE operation_intents
          SET state='committed', result_json=$3::jsonb, updated_at=now()
        WHERE id=$1 AND household_id=$2`,
      [storageOperationId, access.householdId, JSON.stringify(result)],
    );
    return result;
  });
}
