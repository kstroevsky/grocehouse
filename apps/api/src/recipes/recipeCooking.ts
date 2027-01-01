import {
  convertQuantity,
  type ConversionStatus,
  type QuantityConversionResult,
  type RecipeDemandAvailability,
} from "@groceries/domain";
import type { RecipeCookRequest } from "@groceries/contracts";
import type { AccessContext } from "../household/accessContext.js";
import { householdScopedId, operationStorageId } from "../household/accessContext.js";
import type { Database, DatabaseSession } from "../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../operationIntents.js";
import { buildPreparationEvidenceSnapshot, type PreparationEvidenceSnapshot } from "../preparations/preparationEvidence.js";
import { loadProductConversionSettings } from "../products/productConversions.js";
import { previewRecipe } from "./recipePreview.js";
import { loadRecipeDefinition } from "./recipes.js";

const EPSILON = 1e-9;

interface LockedLotRow extends Record<string, unknown> {
  id: string;
  product_id: string;
  remaining_quantity: number | string;
  normalized_unit: "piece" | "g" | "ml";
  freshness_assessment: string | null;
}

interface LockedMovementRow extends Record<string, unknown> {
  id: string;
  kind: string;
  lot_id: string;
  quantity: number | string;
  normalized_unit: "piece" | "g" | "ml";
  occurred_at: Date | string;
  reason: string | null;
}

interface PreparedInput {
  source: "fresh" | "linked";
  ingredientPath: string[];
  lotId: string;
  movementId?: string;
  expectedRemaining: number;
  quantity: number;
  unit: "piece" | "g" | "ml";
  conversion: QuantityConversionResult;
  demand: RecipeDemandAvailability;
}

export interface RecipeCookingResult extends Record<string, unknown> {
  preparationId: string;
  recipeId: string;
  recipeVersion: number;
  servings: number;
  status: ConversionStatus;
  preparedAt: string;
  outputProductId: string;
  outputLotId: string;
  outputMovementId: string;
  output: {
    quantity: number;
    unit: "piece" | "g" | "ml";
    location?: string;
  };
  evidence: PreparationEvidenceSnapshot;
  inputMovements: Array<{
    movementId: string;
    ingredientPath: string[];
    lotId: string;
    quantity: number;
    unit: "piece" | "g" | "ml";
    remaining: number;
    conversion: QuantityConversionResult;
  }>;
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function pathKey(path: readonly string[]): string {
  return JSON.stringify(path);
}

function combineStatus(a: ConversionStatus, b: ConversionStatus): ConversionStatus {
  if (a === "incomplete" || b === "incomplete") return "incomplete";
  if (a === "estimated" || b === "estimated") return "estimated";
  return "exact";
}

async function loadAndLockLots(
  tx: DatabaseSession,
  householdId: string,
  lotIds: readonly string[],
): Promise<Map<string, LockedLotRow>> {
  const uniqueLotIds = [...new Set(lotIds)].sort();
  const placeholders = uniqueLotIds.map((_, index) => `$${index + 2}`).join(",");
  const result = await tx.query<LockedLotRow>(
    `SELECT l.id, l.product_id, l.remaining_quantity, l.normalized_unit,
            (SELECT e.metadata->>'assessment'
               FROM stock_lot_events e
              WHERE e.household_id=l.household_id
                AND e.lot_id=l.id
                AND e.kind='freshness_assessment'
              ORDER BY e.occurred_at DESC, e.id DESC
              LIMIT 1) AS freshness_assessment
       FROM stock_lots l
      WHERE l.household_id=$1
        AND l.id IN (${placeholders})
      ORDER BY l.id
      FOR UPDATE`,
    [householdId, ...uniqueLotIds],
  );
  return new Map(result.rows.map((row) => [row.id, row]));
}

async function loadAndLockLinkedMovements(
  tx: DatabaseSession,
  householdId: string,
  movementIds: readonly string[],
): Promise<{
  movements: Map<string, LockedMovementRow>;
  reversedMovementIds: Set<string>;
  linkedPreparationIds: Map<string, string>;
}> {
  const uniqueMovementIds = [...new Set(movementIds)].sort();
  if (uniqueMovementIds.length === 0) {
    return {
      movements: new Map(),
      reversedMovementIds: new Set(),
      linkedPreparationIds: new Map(),
    };
  }
  const placeholders = uniqueMovementIds.map((_, index) => `$${index + 2}`).join(",");
  const movements = await tx.query<LockedMovementRow>(
    `SELECT id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata->>'reason' AS reason
       FROM stock_movements
      WHERE household_id=$1
        AND id IN (${placeholders})
      ORDER BY id
      FOR UPDATE`,
    [householdId, ...uniqueMovementIds],
  );
  const reversals = await tx.query<{ reverses_movement_id: string } & Record<string, unknown>>(
    `SELECT reverses_movement_id
       FROM stock_movements
      WHERE household_id=$1
        AND reverses_movement_id IN (${placeholders})`,
    [householdId, ...uniqueMovementIds],
  );
  const links = await tx.query<{
    movement_id: string;
    preparation_id: string;
  } & Record<string, unknown>>(
    `SELECT input.movement_id, input.preparation_id
       FROM recipe_preparation_inputs input
       JOIN recipe_preparations preparation ON preparation.id=input.preparation_id
      WHERE preparation.household_id=$1
        AND input.movement_id IN (${placeholders})`,
    [householdId, ...uniqueMovementIds],
  );
  return {
    movements: new Map(movements.rows.map((row) => [row.id, row])),
    reversedMovementIds: new Set(reversals.rows.map((row) => row.reverses_movement_id)),
    linkedPreparationIds: new Map(links.rows.map((row) => [row.movement_id, row.preparation_id])),
  };
}

async function resolveOutputProduct(
  tx: DatabaseSession,
  access: AccessContext,
  recipeId: string,
  recipeName: string,
  output: RecipeCookRequest["output"],
): Promise<string> {
  if (output.productId) {
    const existing = await tx.query<{ id: string } & Record<string, unknown>>(
      `SELECT id
         FROM products
        WHERE id=$1
          AND (owner_household_id IS NULL OR owner_household_id=$2)
        LIMIT 1`,
      [output.productId, access.householdId],
    );
    if (!existing.rows[0]) throw apiError(404, `Output product ${output.productId} was not found`);
    return output.productId;
  }

  const productId = householdScopedId("prepared-product", access.householdId, recipeId);
  await tx.query(
    `INSERT INTO products(id, kind, display_name, owner_household_id)
     VALUES($1,'generic',$2,$3)
     ON CONFLICT (id) DO NOTHING`,
    [productId, output.displayName ?? recipeName, access.householdId],
  );
  const existing = await tx.query<{ owner_household_id: string | null } & Record<string, unknown>>(
    "SELECT owner_household_id FROM products WHERE id=$1",
    [productId],
  );
  if (existing.rows[0]?.owner_household_id !== access.householdId) {
    throw apiError(409, `Prepared output product id ${productId} is already in use`);
  }
  return productId;
}

export async function cookRecipe(
  db: Database,
  access: AccessContext,
  recipeId: string,
  recipeVersion: number,
  body: RecipeCookRequest,
): Promise<RecipeCookingResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({
    kind: "recipe_cook",
    recipeId,
    recipeVersion,
    servings: body.servings,
    overrides: body.overrides ?? [],
    inputs: body.inputs,
    output: body.output,
    eventAt: body.eventAt ?? null,
  });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as RecipeCookingResult;

    const recipe = await loadRecipeDefinition(tx, access.householdId, recipeId, recipeVersion);
    if (!recipe) throw apiError(404, `Recipe ${recipeId}@${recipeVersion} was not found`);

    const preparedAt = body.eventAt ?? new Date().toISOString();
    const linkedInputs = body.inputs.filter((input) => "linkedMovementId" in input);
    const linked = await loadAndLockLinkedMovements(
      tx,
      access.householdId,
      linkedInputs.map((input) => input.linkedMovementId),
    );
    for (const input of linkedInputs) {
      const movement = linked.movements.get(input.linkedMovementId);
      if (!movement) throw apiError(404, `Movement ${input.linkedMovementId} was not found`);
      if (movement.kind !== "consume") {
        throw apiError(409, `Movement ${movement.id} is ${movement.kind}, not an ingredient-use movement`);
      }
      if (movement.reason === "prepared_dish_meal") {
        throw apiError(409, `Movement ${movement.id} records prepared-dish eating and cannot be linked as ingredient use`);
      }
      if (linked.reversedMovementIds.has(movement.id)) {
        throw apiError(409, `Movement ${movement.id} is already reversed`);
      }
      const linkedPreparationId = linked.linkedPreparationIds.get(movement.id);
      if (linkedPreparationId) {
        throw apiError(409, `Movement ${movement.id} is already linked to preparation ${linkedPreparationId}`);
      }
      if (new Date(movement.occurred_at).getTime() > new Date(preparedAt).getTime()) {
        throw apiError(409, `Movement ${movement.id} occurs after the preparation time`);
      }
    }

    const lotIds = body.inputs.flatMap((input) => {
      if ("linkedMovementId" in input) {
        const movement = linked.movements.get(input.linkedMovementId);
        return movement ? [movement.lot_id] : [];
      }
      return [input.lotId];
    });
    const lots = await loadAndLockLots(tx, access.householdId, lotIds);
    // A separate statement after acquiring the locks sees a competing committed assessment.
    const preview = await previewRecipe(tx, access.householdId, recipe, body.servings, body.overrides ?? []);
    if (preview.demand.issues.length > 0) {
      throw apiError(409, `Recipe demand is unresolved: ${preview.demand.issues.map((issue) => issue.kind).join(", ")}`);
    }

    const demandByPath = new Map(preview.availability.demands.map((demand) => [pathKey(demand.ingredientPath), demand]));
    const candidates = new Map(preview.availability.demands.flatMap(demand =>
      demand.candidateLots.map(candidate => [candidate.lotId, candidate] as const)));
    const expectedByLot = new Map<string, number>();
    const deductionByLot = new Map<string, number>();
    const convertedByDemand = new Map<string, number>();
    const preparedInputs: PreparedInput[] = [];
    const settingsByProduct = new Map<string, Awaited<ReturnType<typeof loadProductConversionSettings>>>();
    let preparationStatus: ConversionStatus = preview.demand.status;

    for (const input of body.inputs) {
      const demand = demandByPath.get(pathKey(input.ingredientPath));
      if (!demand) throw apiError(400, `Recipe input path ${input.ingredientPath.join("/")} was not found`);
      let movement: LockedMovementRow | undefined;
      let lotId: string;
      let quantity: number;
      let unit: "piece" | "g" | "ml";
      let expectedRemaining: number;
      if ("linkedMovementId" in input) {
        movement = linked.movements.get(input.linkedMovementId)!;
        lotId = movement.lot_id;
        quantity = Number(movement.quantity);
        unit = movement.normalized_unit;
        expectedRemaining = Number(lots.get(lotId)?.remaining_quantity);
      } else {
        lotId = input.lotId;
        quantity = input.quantity;
        unit = input.unit;
        expectedRemaining = input.expectedRemaining;
      }
      const lot = lots.get(lotId);
      if (!lot) throw apiError(404, `Lot ${lotId} was not found`);
      if (lot.product_id !== demand.productId) {
        throw apiError(409, `Lot ${lotId} contains ${lot.product_id}, expected ${demand.productId}`);
      }
      if (lot.normalized_unit !== unit) {
        if (movement) {
          throw apiError(409, `Movement ${movement.id} uses ${unit}, but lot ${lotId} uses ${lot.normalized_unit}`);
        }
        throw apiError(400, `Lot ${lotId} uses ${lot.normalized_unit}, not ${unit}`);
      }

      const currentRemaining = Number(lot.remaining_quantity);
      if (!movement) {
        if (lot.freshness_assessment === "spoiled") {
          throw apiError(409, `Lot ${lotId} is marked spoiled`);
        }
        const candidate = candidates.get(lotId);
        if (candidate?.checkDate) throw apiError(409, `Lot ${lotId} needs a date check`);
        if ("expectedEvidence" in input && input.expectedEvidence !== undefined && input.expectedEvidence !== candidate?.evidence) {
          throw apiError(409, `Lot ${lotId} evidence changed. Refresh Kitchen before cooking.`);
        }
        const priorExpected = expectedByLot.get(lotId);
        if (priorExpected !== undefined && Math.abs(priorExpected - expectedRemaining) > EPSILON) {
          throw apiError(400, `Lot ${lotId} has conflicting expected remaining quantities`);
        }
        expectedByLot.set(lotId, expectedRemaining);
        if (Math.abs(currentRemaining - expectedRemaining) > EPSILON) {
          throw apiError(409, `Lot ${lotId} changed from expected ${expectedRemaining} to ${currentRemaining} ${unit}`);
        }
        if (!candidate) throw apiError(409, `Lot ${lotId} is no longer available for cooking`);
      } else {
        expectedRemaining = currentRemaining;
      }

      let settings = settingsByProduct.get(demand.productId);
      if (!settings) {
        settings = await loadProductConversionSettings(tx, access.householdId, demand.productId);
        settingsByProduct.set(demand.productId, settings);
      }
      const conversion = convertQuantity(
        { value: quantity, unit },
        demand.required.unit,
        settings.edges,
      );
      if (!conversion.output) {
        throw apiError(409, `Lot ${lotId} cannot be converted from ${unit} to ${demand.required.unit}`);
      }

      const demandKey = pathKey(input.ingredientPath);
      convertedByDemand.set(demandKey, (convertedByDemand.get(demandKey) ?? 0) + conversion.output.value);
      if (!movement) deductionByLot.set(lotId, (deductionByLot.get(lotId) ?? 0) + quantity);
      preparationStatus = combineStatus(preparationStatus, conversion.status);
      preparedInputs.push({
        source: movement ? "linked" : "fresh",
        ingredientPath: [...input.ingredientPath],
        lotId,
        ...(movement ? { movementId: movement.id } : {}),
        expectedRemaining,
        quantity,
        unit,
        conversion,
        demand,
      });
    }

    for (const demand of preview.availability.demands) {
      const allocated = convertedByDemand.get(pathKey(demand.ingredientPath)) ?? 0;
      if (Math.abs(allocated - demand.required.value) > EPSILON) {
        throw apiError(
          409,
          `Input allocation for ${demand.ingredientPath.join("/")} is ${allocated} ${demand.required.unit}, expected ${demand.required.value} ${demand.required.unit}`,
        );
      }
    }

    for (const [lotId, deduction] of deductionByLot) {
      const lot = lots.get(lotId)!;
      const remaining = Number(lot.remaining_quantity);
      if (deduction - remaining > EPSILON) {
        throw apiError(409, `Recipe would consume ${deduction} ${lot.normalized_unit} from lot ${lotId}, but only ${remaining} remains`);
      }
    }

    await tx.query(
      `INSERT INTO operation_intents
        (id, household_id, client_operation_id, kind, payload_hash, state, original_event_at)
       VALUES($1,$2,$3,'recipe_cook',$4,'started',$5)`,
      [storageOperationId, access.householdId, body.operationId, hash, preparedAt],
    );

    const outputProductId = await resolveOutputProduct(tx, access, recipe.id, recipe.name, body.output);
    const preparationId = `${storageOperationId}:preparation`;
    const outputLotId = `${storageOperationId}:prepared-lot`;
    const outputMovementId = `${storageOperationId}:prepared-output`;
    const evidence = await buildPreparationEvidenceSnapshot(
      tx,
      access.householdId,
      preparedInputs.map((input) => ({ lotId: input.lotId, quantity: input.quantity, unit: input.unit })),
      { quantity: body.output.quantity, unit: body.output.unit },
    );

    await tx.query(
      `INSERT INTO stock_lots
        (id, household_id, product_id, purchase_line_id, acquired_quantity, remaining_quantity, normalized_unit, location)
       VALUES($1,$2,$3,NULL,$4,$4,$5,$6)`,
      [
        outputLotId,
        access.householdId,
        outputProductId,
        body.output.quantity,
        body.output.unit,
        body.output.location ?? null,
      ],
    );

    const inputMovements: RecipeCookingResult["inputMovements"] = [];
    const freshDeductedByLot = new Map<string, number>();
    for (const [index, input] of preparedInputs.entries()) {
      const previousRemaining = Number(lots.get(input.lotId)!.remaining_quantity);
      const previousFreshDeduction = freshDeductedByLot.get(input.lotId) ?? 0;
      const currentFreshDeduction = input.source === "fresh"
        ? previousFreshDeduction + input.quantity
        : previousFreshDeduction;
      if (input.source === "fresh") freshDeductedByLot.set(input.lotId, currentFreshDeduction);
      const movementId = input.movementId ?? `${storageOperationId}:prepared-input:${index}`;
      const remaining = input.source === "linked"
        ? previousRemaining - (deductionByLot.get(input.lotId) ?? 0)
        : previousRemaining - currentFreshDeduction;
      if (input.source === "fresh") {
        await tx.query(
          `INSERT INTO stock_movements
            (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
           VALUES($1,$2,$3,'prepared_input',$4,$5,$6,$7,$8::jsonb)`,
          [
            movementId,
            access.householdId,
            storageOperationId,
            input.lotId,
            input.quantity,
            input.unit,
            preparedAt,
            JSON.stringify({
              preparationId,
              recipeId: recipe.id,
              recipeVersion: recipe.version,
              ingredientPath: input.ingredientPath,
              expectedRemaining: input.expectedRemaining,
              demand: input.demand.required,
              conversion: input.conversion,
            }),
          ],
        );
      }
      inputMovements.push({
        movementId,
        ingredientPath: input.ingredientPath,
        lotId: input.lotId,
        quantity: input.quantity,
        unit: input.unit,
        remaining,
        conversion: input.conversion,
      });
    }

    for (const [lotId, deduction] of deductionByLot) {
      const remaining = Number(lots.get(lotId)!.remaining_quantity) - deduction;
      await tx.query(
        "UPDATE stock_lots SET remaining_quantity=$3 WHERE id=$1 AND household_id=$2",
        [lotId, access.householdId, remaining],
      );
    }

    await tx.query(
      `INSERT INTO stock_movements
        (id, household_id, operation_id, kind, lot_id, quantity, normalized_unit, occurred_at, metadata)
       VALUES($1,$2,$3,'prepared_output',$4,$5,$6,$7,$8::jsonb)`,
      [
        outputMovementId,
        access.householdId,
        storageOperationId,
        outputLotId,
        body.output.quantity,
        body.output.unit,
        preparedAt,
        JSON.stringify({
          preparationId,
          recipeId: recipe.id,
          recipeVersion: recipe.version,
          servings: body.servings,
          overrides: body.overrides ?? [],
        }),
      ],
    );

    await tx.query(
      `INSERT INTO recipe_preparations
        (id, household_id, operation_id, recipe_id, recipe_version, servings, status, overrides_json,
         output_product_id, output_lot_id, output_movement_id, output_quantity, output_unit,
         prepared_at, prepared_by_member_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15)`,
      [
        preparationId,
        access.householdId,
        storageOperationId,
        recipe.id,
        recipe.version,
        body.servings,
        preparationStatus,
        JSON.stringify(body.overrides ?? []),
        outputProductId,
        outputLotId,
        outputMovementId,
        body.output.quantity,
        body.output.unit,
        preparedAt,
        access.memberId,
      ],
    );

    await tx.query(
      `INSERT INTO recipe_preparation_evidence
        (preparation_id, cost_status, cost_known_minor, cost_total_minor, cost_currency,
         cost_json, nutrition_status, nutrition_json)
       VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb)`,
      [
        preparationId,
        evidence.cost.status,
        evidence.cost.knownMinor,
        evidence.cost.totalMinor,
        evidence.cost.currency,
        JSON.stringify(evidence.cost),
        evidence.nutrition.status,
        JSON.stringify(evidence.nutrition),
      ],
    );

    for (const [index, input] of preparedInputs.entries()) {
      const converted = input.conversion.output!;
      await tx.query(
        `INSERT INTO recipe_preparation_inputs
          (preparation_id, position, ingredient_path, lot_id, movement_id, expected_remaining,
           quantity, unit, converted_quantity, converted_unit, conversion_status, conversion_path)
         VALUES($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
        [
          preparationId,
          index,
          JSON.stringify(input.ingredientPath),
          input.lotId,
          inputMovements[index]!.movementId,
          input.expectedRemaining,
          input.quantity,
          input.unit,
          converted.value,
          converted.unit,
          input.conversion.status,
          JSON.stringify(input.conversion.path),
        ],
      );
    }

    const result: RecipeCookingResult = {
      preparationId,
      recipeId: recipe.id,
      recipeVersion: recipe.version,
      servings: body.servings,
      status: preparationStatus,
      preparedAt,
      outputProductId,
      outputLotId,
      outputMovementId,
      output: {
        quantity: body.output.quantity,
        unit: body.output.unit,
        ...(body.output.location ? { location: body.output.location } : {}),
      },
      evidence,
      inputMovements,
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
