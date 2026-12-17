import type {
  AddRecipeShoppingRequest,
  CreateDepletionShoppingIntentRequest,
  CreateShoppingIntentRequest,
  ResolveShoppingIntentRequest,
  UpdateShoppingIntentRequest,
} from "@groceries/contracts";
import type {
  DerivedShoppingRequirement,
  RecipeDefinition,
  Unit,
} from "@groceries/domain";
import type { AccessContext } from "../household/accessContext.js";
import { householdScopedId, operationStorageId } from "../household/accessContext.js";
import type { Database, DatabaseSession } from "../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../operationIntents.js";
import { previewRecipe } from "../recipes/recipePreview.js";

type JsonObject = Record<string, unknown>;
type ShoppingOriginKind = "explicit_user" | "recipe" | "minimum_stock" | "depletion_event";
type ShoppingQuantityStatus = "exact" | "estimated" | "incomplete";
type ShoppingIntentState = "active" | "resolved";
type ShoppingResolution = "completed" | "no_longer_needed" | "dismissed";

interface ShoppingIntentRow extends Record<string, unknown> {
  id: string;
  product_id: string;
  product_name: string;
  source_movement_id: string | null;
  origin_kind: ShoppingOriginKind;
  origin_json: JsonObject | string;
  quantity: number | string | null;
  unit: Unit | null;
  quantity_status: ShoppingQuantityStatus;
  state: ShoppingIntentState;
  resolution: ShoppingResolution | null;
  created_by_member_id: string;
  resolved_by_member_id: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  resolved_at: string | Date | null;
}

export interface ShoppingIntent extends JsonObject {
  id: string;
  productId: string;
  productName: string;
  sourceMovementId: string | null;
  origin: JsonObject & { kind: ShoppingOriginKind };
  quantity: { value: number; unit: Unit } | null;
  unit: Unit | null;
  quantityStatus: ShoppingQuantityStatus;
  state: ShoppingIntentState;
  resolution: ShoppingResolution | null;
  createdByMemberId: string;
  resolvedByMemberId: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface ShoppingIntentCreateResult extends JsonObject {
  intents: ShoppingIntent[];
}

export interface ShoppingIntentResolveResult extends JsonObject {
  intent: ShoppingIntent;
}

export interface ShoppingIntentUpdateResult extends JsonObject {
  intent: ShoppingIntent;
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function jsonObject(value: JsonObject | string): JsonObject {
  if (typeof value !== "string") return value;
  return JSON.parse(value) as JsonObject;
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapIntent(row: ShoppingIntentRow): ShoppingIntent {
  const origin = jsonObject(row.origin_json) as JsonObject & { kind: ShoppingOriginKind };
  return {
    id: row.id,
    productId: row.product_id,
    productName: row.product_name,
    sourceMovementId: row.source_movement_id,
    origin,
    quantity: row.quantity === null || row.unit === null
      ? null
      : { value: Number(row.quantity), unit: row.unit },
    unit: row.unit,
    quantityStatus: row.quantity_status,
    state: row.state,
    resolution: row.resolution,
    createdByMemberId: row.created_by_member_id,
    resolvedByMemberId: row.resolved_by_member_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    resolvedAt: row.resolved_at === null ? null : iso(row.resolved_at),
  };
}

async function queryShoppingIntents(
  db: DatabaseSession,
  householdId: string,
  options: { includeResolved?: boolean; ids?: readonly string[] } = {},
): Promise<ShoppingIntent[]> {
  const ids = options.ids ?? [];
  if (options.ids && ids.length === 0) return [];
  const stateClause = options.includeResolved ? "" : "AND intent.state='active'";
  const idClause = options.ids
    ? `AND intent.id IN (${ids.map((_, index) => `$${index + 2}`).join(",")})`
    : "";
  const result = await db.query<ShoppingIntentRow>(
    `SELECT intent.id,
            intent.product_id,
            product.display_name AS product_name,
            intent.source_movement_id,
            intent.origin_kind,
            intent.origin_json,
            intent.quantity,
            intent.unit,
            intent.quantity_status,
            intent.state,
            intent.resolution,
            intent.created_by_member_id,
            intent.resolved_by_member_id,
            intent.created_at,
            intent.updated_at,
            intent.resolved_at
       FROM shopping_intents intent
       JOIN products product ON product.id=intent.product_id
      WHERE intent.household_id=$1
        ${stateClause}
        ${idClause}
      ORDER BY intent.created_at, intent.id`,
    [householdId, ...ids],
  );
  return result.rows.map(mapIntent);
}

export async function listShoppingIntents(
  db: DatabaseSession,
  householdId: string,
  includeResolved = false,
): Promise<ShoppingIntent[]> {
  return queryShoppingIntents(db, householdId, { includeResolved });
}

async function requireAccessibleProduct(db: DatabaseSession, householdId: string, productId: string): Promise<void> {
  const result = await db.query<{ id: string } & Record<string, unknown>>(
    `SELECT id
       FROM products
      WHERE id=$1
        AND (owner_household_id IS NULL OR owner_household_id=$2)
      LIMIT 1`,
    [productId, householdId],
  );
  if (!result.rows[0]) throw apiError(404, `Product ${productId} was not found`);
}

async function insertOperation(
  db: DatabaseSession,
  storageOperationId: string,
  access: AccessContext,
  clientOperationId: string,
  kind: string,
  hash: string,
  eventAt: string,
): Promise<void> {
  await db.query(
    `INSERT INTO operation_intents
      (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
     VALUES($1,$2,$3,$4,$5,'started',$6)`,
    [storageOperationId, access.householdId, clientOperationId, kind, hash, eventAt],
  );
}

async function commitOperation(
  db: DatabaseSession,
  storageOperationId: string,
  householdId: string,
  result: JsonObject,
): Promise<void> {
  await db.query(
    `UPDATE operation_intents
        SET state='committed', result_json=$3::jsonb, updated_at=now()
      WHERE id=$1 AND household_id=$2`,
    [storageOperationId, householdId, JSON.stringify(result)],
  );
}

export async function createExplicitShoppingIntent(
  db: Database,
  access: AccessContext,
  body: CreateShoppingIntentRequest,
): Promise<ShoppingIntentCreateResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({
    kind: "shopping_intent_create_explicit",
    productId: body.productId,
    quantity: body.quantity ?? null,
    note: body.note ?? null,
    eventAt: body.eventAt ?? null,
  });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as ShoppingIntentCreateResult;

    await requireAccessibleProduct(tx, access.householdId, body.productId);
    await lockOperationKey(tx, householdScopedId("shopping-explicit-product", access.householdId, body.productId));
    const active = await tx.query<{ id: string } & Record<string, unknown>>(
      `SELECT id FROM shopping_intents
        WHERE household_id=$1 AND product_id=$2
          AND origin_kind='explicit_user' AND state='active'
        LIMIT 1`,
      [access.householdId, body.productId],
    );
    if (active.rows[0]) {
      throw apiError(409, "This product is already on the Shopping list. Refresh Shopping to review it.");
    }
    const eventAt = body.eventAt ?? new Date().toISOString();
    const intentId = householdScopedId("shopping", access.householdId, body.operationId);
    await insertOperation(tx, storageOperationId, access, body.operationId, "shopping_intent_create_explicit", hash, eventAt);
    await tx.query(
      `INSERT INTO shopping_intents
        (id, household_id, create_operation_id, product_id, origin_kind, origin_json,
         quantity, unit, quantity_status, created_by_member_id, created_at, updated_at)
       VALUES($1,$2,$3,$4,'explicit_user',$5::jsonb,$6,$7,$8,$9,$10,$10)`,
      [
        intentId,
        access.householdId,
        storageOperationId,
        body.productId,
        JSON.stringify({ kind: "explicit_user", ...(body.note ? { note: body.note } : {}) }),
        body.quantity?.value ?? null,
        body.quantity?.unit ?? null,
        body.quantity ? "exact" : "incomplete",
        access.memberId,
        eventAt,
      ],
    );
    const intents = await queryShoppingIntents(tx, access.householdId, { includeResolved: true, ids: [intentId] });
    const result: ShoppingIntentCreateResult = { intents };
    await commitOperation(tx, storageOperationId, access.householdId, result);
    return result;
  });
}

interface DepletionMovementRow extends Record<string, unknown> {
  id: string;
  lot_id: string;
  product_id: string;
  kind: string;
  quantity: number | string;
  normalized_unit: "piece" | "g" | "ml";
  occurred_at: string | Date;
  metadata: JsonObject | string | null;
  reversed: boolean;
}

function movementMetadata(value: JsonObject | string | null): JsonObject {
  if (value === null) return {};
  return typeof value === "string" ? JSON.parse(value) as JsonObject : value;
}

function assertDepletionMovement(movement: DepletionMovementRow): JsonObject {
  if (["consume", "discard", "prepared_input"].includes(movement.kind)) return {};
  if (movement.kind !== "correction") {
    throw apiError(400, `Movement ${movement.id} does not represent stock depletion`);
  }
  const metadata = movementMetadata(movement.metadata);
  const delta = Number(metadata.delta);
  if (!Number.isFinite(delta) || delta >= 0) {
    throw apiError(400, `Correction movement ${movement.id} does not represent stock depletion`);
  }
  return { correctionDelta: delta };
}

export async function createDepletionShoppingIntent(
  db: Database,
  access: AccessContext,
  movementId: string,
  body: CreateDepletionShoppingIntentRequest,
): Promise<ShoppingIntentCreateResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({
    kind: "shopping_intent_create_depletion",
    movementId,
    quantity: body.quantity ?? null,
    note: body.note ?? null,
    eventAt: body.eventAt ?? null,
  });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as ShoppingIntentCreateResult;
    await lockOperationKey(tx, householdScopedId("shopping-depletion-source", access.householdId, movementId));

    const existing = await tx.query<{ id: string } & Record<string, unknown>>(
      `SELECT id
         FROM shopping_intents
        WHERE household_id=$1 AND source_movement_id=$2
        LIMIT 1`,
      [access.householdId, movementId],
    );
    if (existing.rows[0]) throw apiError(409, `Movement ${movementId} already has a shopping intent`);

    const movementResult = await tx.query<DepletionMovementRow>(
      `SELECT movement.id, movement.lot_id, lot.product_id, movement.kind,
              movement.quantity, movement.normalized_unit, movement.occurred_at, movement.metadata,
              EXISTS(
                SELECT 1 FROM stock_movements reversal
                 WHERE reversal.household_id=movement.household_id
                   AND reversal.reverses_movement_id=movement.id
              ) AS reversed
         FROM stock_movements movement
         JOIN stock_lots lot
           ON lot.id=movement.lot_id AND lot.household_id=movement.household_id
        WHERE movement.id=$1 AND movement.household_id=$2
        LIMIT 1`,
      [movementId, access.householdId],
    );
    const movement = movementResult.rows[0];
    if (!movement) throw apiError(404, `Movement ${movementId} was not found`);
    if (movement.reversed) throw apiError(409, `Movement ${movementId} is already reversed`);
    const movementEvidence = assertDepletionMovement(movement);

    const eventAt = body.eventAt ?? new Date().toISOString();
    const quantity = body.quantity ?? {
      value: Number(movement.quantity),
      unit: movement.normalized_unit,
    };
    const intentId = householdScopedId("shopping", access.householdId, body.operationId);
    const origin = {
      kind: "depletion_event",
      householdId: access.householdId,
      sourceMovement: {
        id: movement.id,
        lotId: movement.lot_id,
        productId: movement.product_id,
        kind: movement.kind,
        quantity: { value: Number(movement.quantity), unit: movement.normalized_unit },
        occurredAt: iso(movement.occurred_at),
        ...movementEvidence,
      },
      materialization: {
        memberId: access.memberId,
        eventAt,
        quantity,
        ...(body.note ? { note: body.note } : {}),
      },
    };

    await insertOperation(tx, storageOperationId, access, body.operationId, "shopping_intent_create_depletion", hash, eventAt);
    await tx.query(
      `INSERT INTO shopping_intents
        (id, household_id, create_operation_id, product_id, source_movement_id, origin_kind, origin_json,
         quantity, unit, quantity_status, created_by_member_id, created_at, updated_at)
       VALUES($1,$2,$3,$4,$5,'depletion_event',$6::jsonb,$7,$8,'exact',$9,$10,$10)`,
      [
        intentId,
        access.householdId,
        storageOperationId,
        movement.product_id,
        movement.id,
        JSON.stringify(origin),
        quantity.value,
        quantity.unit,
        access.memberId,
        eventAt,
      ],
    );
    const intents = await queryShoppingIntents(tx, access.householdId, { includeResolved: true, ids: [intentId] });
    const result: ShoppingIntentCreateResult = { intents };
    await commitOperation(tx, storageOperationId, access.householdId, result);
    return result;
  });
}

function recipeOrigin(requirement: DerivedShoppingRequirement): JsonObject & {
  kind: "recipe";
  preferredShoppingUnit: Unit | null;
  targetUnit: Unit;
  contributions: JsonObject[];
} {
  return {
    kind: "recipe",
    preferredShoppingUnit: requirement.preferredShoppingUnit,
    targetUnit: requirement.targetUnit,
    contributions: requirement.contributions.map((contribution) => ({
      recipe: contribution.recipe,
      servings: contribution.servings,
      scale: contribution.scale,
      ingredientPath: contribution.ingredientPath,
      productId: contribution.productId,
      demand: contribution.demand,
      availability: contribution.availability,
      preferredShoppingUnit: contribution.preferredShoppingUnit,
      shoppingConversion: contribution.shoppingConversion,
    })),
  };
}

function combinedQuantityStatus(
  current: ShoppingQuantityStatus,
  incoming: ShoppingQuantityStatus,
): ShoppingQuantityStatus {
  if (current === "incomplete" || incoming === "incomplete") return "incomplete";
  if (current === "estimated" || incoming === "estimated") return "estimated";
  return "exact";
}

export async function createRecipeShoppingIntents(
  db: Database,
  access: AccessContext,
  recipe: RecipeDefinition,
  body: AddRecipeShoppingRequest,
): Promise<ShoppingIntentCreateResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({
    kind: "shopping_intent_create_recipe",
    recipe: { id: recipe.id, version: recipe.version },
    servings: body.servings,
    overrides: body.overrides ?? [],
    eventAt: body.eventAt ?? null,
  });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as ShoppingIntentCreateResult;

    await lockOperationKey(tx, householdScopedId("shopping-recipe-list", access.householdId, "active"));

    const preview = await previewRecipe(tx, access.householdId, recipe, body.servings, body.overrides);
    const eventAt = body.eventAt ?? new Date().toISOString();
    await insertOperation(tx, storageOperationId, access, body.operationId, "shopping_intent_create_recipe", hash, eventAt);

    const intentIds = new Set<string>();
    for (const [index, requirement] of preview.shopping.requirements.entries()) {
      const unit = requirement.quantity?.unit ?? requirement.targetUnit;
      const incomingOrigin = recipeOrigin(requirement);
      const existing = requirement.quantity === null ? null : await tx.query<{
        id: string;
        origin_json: JsonObject | string;
        quantity: number | string;
        quantity_status: ShoppingQuantityStatus;
      } & Record<string, unknown>>(
        `SELECT id, origin_json, quantity, quantity_status
           FROM shopping_intents
          WHERE household_id=$1
            AND product_id=$2
            AND origin_kind='recipe'
            AND state='active'
            AND unit=$3
            AND quantity IS NOT NULL
            AND origin_json->>'kind'='recipe'
            AND origin_json->>'preferredShoppingUnit' IS NOT DISTINCT FROM $4
            AND origin_json->>'targetUnit'=$5
            AND jsonb_typeof(origin_json->'contributions')='array'
          ORDER BY created_at, id
          LIMIT 1
          FOR UPDATE`,
        [
          access.householdId,
          requirement.productId,
          unit,
          requirement.preferredShoppingUnit,
          requirement.targetUnit,
        ],
      );
      const current = existing?.rows[0];
      const currentOrigin = current ? jsonObject(current.origin_json) : null;
      if (
        current
        && currentOrigin?.kind === "recipe"
        && Array.isArray(currentOrigin.contributions)
        && requirement.quantity
      ) {
        const origin = {
          ...currentOrigin,
          contributions: [...currentOrigin.contributions, ...incomingOrigin.contributions],
        };
        await tx.query(
          `UPDATE shopping_intents
              SET origin_json=$3::jsonb, quantity=$4, quantity_status=$5, updated_at=$6
            WHERE id=$1 AND household_id=$2`,
          [
            current.id,
            access.householdId,
            JSON.stringify(origin),
            Number(current.quantity) + requirement.quantity.value,
            combinedQuantityStatus(current.quantity_status, requirement.status),
            eventAt,
          ],
        );
        intentIds.add(current.id);
        continue;
      }

      const intentId = householdScopedId("shopping", access.householdId, `${body.operationId}:${index}`);
      intentIds.add(intentId);
      await tx.query(
        `INSERT INTO shopping_intents
          (id, household_id, create_operation_id, product_id, origin_kind, origin_json,
           quantity, unit, quantity_status, created_by_member_id, created_at, updated_at)
         VALUES($1,$2,$3,$4,'recipe',$5::jsonb,$6,$7,$8,$9,$10,$10)`,
        [
          intentId,
          access.householdId,
          storageOperationId,
          requirement.productId,
          JSON.stringify(incomingOrigin),
          requirement.quantity?.value ?? null,
          unit,
          requirement.status,
          access.memberId,
          eventAt,
        ],
      );
    }

    const intents = await queryShoppingIntents(tx, access.householdId, { includeResolved: true, ids: [...intentIds] });
    const result: ShoppingIntentCreateResult = { intents };
    await commitOperation(tx, storageOperationId, access.householdId, result);
    return result;
  });
}

export async function updateShoppingIntent(
  db: Database,
  access: AccessContext,
  intentId: string,
  body: UpdateShoppingIntentRequest,
): Promise<ShoppingIntentUpdateResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({
    kind: "shopping_intent_update_explicit",
    intentId,
    expectedUpdatedAt: body.expectedUpdatedAt,
    quantity: body.quantity,
    note: body.note,
    eventAt: body.eventAt ?? null,
  });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as ShoppingIntentUpdateResult;

    const existing = await tx.query<{
      state: ShoppingIntentState;
      origin_kind: ShoppingOriginKind;
      origin_json: JsonObject | string;
      updated_at: string | Date;
    } & Record<string, unknown>>(
      `SELECT state, origin_kind, origin_json, updated_at
         FROM shopping_intents
        WHERE id=$1 AND household_id=$2
        FOR UPDATE`,
      [intentId, access.householdId],
    );
    const row = existing.rows[0];
    if (!row) throw apiError(404, `Shopping intent ${intentId} was not found`);
    if (row.state !== "active") throw apiError(409, `Shopping intent ${intentId} is already resolved`);
    if (row.origin_kind !== "explicit_user") {
      throw apiError(409, "Only manually added shopping items can be edited");
    }
    if (iso(row.updated_at) !== body.expectedUpdatedAt) {
      throw apiError(409, "Shopping item changed. Refresh Shopping before editing it again");
    }

    const origin = { ...jsonObject(row.origin_json) };
    if (body.note) origin.note = body.note;
    else delete origin.note;

    const eventAt = body.eventAt ?? new Date().toISOString();
    await insertOperation(tx, storageOperationId, access, body.operationId, "shopping_intent_update_explicit", hash, eventAt);
    await tx.query(
      `UPDATE shopping_intents
          SET origin_json=$3::jsonb, quantity=$4, unit=$5,
              quantity_status=$6,
              updated_at=GREATEST($7::timestamptz, updated_at + interval '1 millisecond')
        WHERE id=$1 AND household_id=$2`,
      [
        intentId,
        access.householdId,
        JSON.stringify(origin),
        body.quantity?.value ?? null,
        body.quantity?.unit ?? null,
        body.quantity ? "exact" : "incomplete",
        eventAt,
      ],
    );
    const intent = (await queryShoppingIntents(tx, access.householdId, {
      includeResolved: true, ids: [intentId],
    }))[0]!;
    const result: ShoppingIntentUpdateResult = { intent };
    await commitOperation(tx, storageOperationId, access.householdId, result);
    return result;
  });
}

export async function resolveShoppingIntent(
  db: Database,
  access: AccessContext,
  intentId: string,
  body: ResolveShoppingIntentRequest,
): Promise<ShoppingIntentResolveResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({
    kind: "shopping_intent_resolve",
    intentId,
    resolution: body.resolution,
    eventAt: body.eventAt ?? null,
  });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as ShoppingIntentResolveResult;

    const existing = await tx.query<{ state: ShoppingIntentState } & Record<string, unknown>>(
      `SELECT state
         FROM shopping_intents
        WHERE id=$1 AND household_id=$2
        FOR UPDATE`,
      [intentId, access.householdId],
    );
    if (!existing.rows[0]) throw apiError(404, `Shopping intent ${intentId} was not found`);
    if (existing.rows[0].state !== "active") throw apiError(409, `Shopping intent ${intentId} is already resolved`);

    const eventAt = body.eventAt ?? new Date().toISOString();
    await insertOperation(tx, storageOperationId, access, body.operationId, "shopping_intent_resolve", hash, eventAt);
    await tx.query(
      `UPDATE shopping_intents
          SET state='resolved', resolution=$3, resolved_by_member_id=$4,
              resolve_operation_id=$5, resolved_at=$6, updated_at=$6
        WHERE id=$1 AND household_id=$2`,
      [intentId, access.householdId, body.resolution, access.memberId, storageOperationId, eventAt],
    );
    const intent = (await queryShoppingIntents(tx, access.householdId, { includeResolved: true, ids: [intentId] }))[0]!;
    const result: ShoppingIntentResolveResult = { intent };
    await commitOperation(tx, storageOperationId, access.householdId, result);
    return result;
  });
}
