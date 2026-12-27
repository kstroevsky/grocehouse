import type {
  DeleteMinimumStockRuleRequest,
  MinimumStockRuleRequest,
  RefreshMinimumStockRequest,
} from "@groceries/contracts";
import {
  convertQuantity,
  type ConversionStatus,
  type QuantityConversionEdge,
  type QuantityConversionResult,
  type Unit,
} from "@groceries/domain";
import type { AccessContext } from "../household/accessContext.js";
import { householdScopedId, operationStorageId } from "../household/accessContext.js";
import type { Database, DatabaseSession } from "../db/client.js";
import { lockOperationKey, payloadHash, readExistingOperation } from "../operationIntents.js";
import { loadProductConversionSettings } from "../products/productConversions.js";
import { listShoppingIntents, type ShoppingIntent } from "../shopping/shoppingList.js";
import { loadUsableStockLots, type UsableStockLot } from "./usableStock.js";

type JsonObject = Record<string, unknown>;

interface MinimumStockRuleRow extends Record<string, unknown> {
  household_id: string;
  product_id: string;
  product_name: string;
  minimum_quantity: number | string;
  unit: Unit;
  target_quantity: number | string | null;
  created_by_member_id: string;
  updated_by_member_id: string;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface MinimumStockRule extends JsonObject {
  productId: string;
  productName: string;
  minimum: { value: number; unit: Unit };
  target: { value: number; unit: Unit } | null;
  createdByMemberId: string;
  updatedByMemberId: string;
  createdAt: string;
  updatedAt: string;
}

export interface MinimumStockRefreshResult extends JsonObject {
  intents: ShoppingIntent[];
  resolvedIntentIds: string[];
}

function apiError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRule(row: MinimumStockRuleRow): MinimumStockRule {
  return {
    productId: row.product_id,
    productName: row.product_name,
    minimum: { value: Number(row.minimum_quantity), unit: row.unit },
    target: row.target_quantity === null ? null : { value: Number(row.target_quantity), unit: row.unit },
    createdByMemberId: row.created_by_member_id,
    updatedByMemberId: row.updated_by_member_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

async function queryRules(db: DatabaseSession, householdId: string): Promise<MinimumStockRule[]> {
  const result = await db.query<MinimumStockRuleRow>(
    `SELECT rule.household_id, rule.product_id, product.display_name AS product_name,
            rule.minimum_quantity, rule.unit, rule.target_quantity,
            rule.created_by_member_id, rule.updated_by_member_id,
            rule.created_at, rule.updated_at
       FROM shopping_minimum_rules rule
       JOIN products product ON product.id=rule.product_id
      WHERE rule.household_id=$1
      ORDER BY product.display_name, rule.product_id`,
    [householdId],
  );
  return result.rows.map(mapRule);
}

export async function listMinimumStockRules(db: DatabaseSession, householdId: string): Promise<MinimumStockRule[]> {
  return queryRules(db, householdId);
}

async function requireAccessibleProduct(db: DatabaseSession, householdId: string, productId: string): Promise<void> {
  const result = await db.query<{ id: string } & Record<string, unknown>>(
    `SELECT id FROM products
      WHERE id=$1 AND (owner_household_id IS NULL OR owner_household_id=$2)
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

function householdRulesLock(householdId: string): string {
  return householdScopedId("shopping-minimum-rules", householdId, "all");
}

export async function upsertMinimumStockRule(
  db: Database,
  access: AccessContext,
  productId: string,
  body: MinimumStockRuleRequest,
): Promise<{ rule: MinimumStockRule }> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({ kind: "minimum_stock_rule_upsert", productId, minimum: body.minimum, target: body.target ?? null, eventAt: body.eventAt ?? null });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as { rule: MinimumStockRule };
    await lockOperationKey(tx, householdRulesLock(access.householdId));
    await requireAccessibleProduct(tx, access.householdId, productId);

    const eventAt = body.eventAt ?? new Date().toISOString();
    await insertOperation(tx, storageOperationId, access, body.operationId, "minimum_stock_rule_upsert", hash, eventAt);
    await tx.query(
      `INSERT INTO shopping_minimum_rules
        (household_id, product_id, minimum_quantity, unit, target_quantity,
         created_by_member_id, updated_by_member_id, updated_operation_id, created_at, updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8,$8)
       ON CONFLICT(household_id, product_id)
       DO UPDATE SET minimum_quantity=EXCLUDED.minimum_quantity,
                     unit=EXCLUDED.unit,
                     target_quantity=EXCLUDED.target_quantity,
                     updated_by_member_id=EXCLUDED.updated_by_member_id,
                     updated_operation_id=EXCLUDED.updated_operation_id,
                     updated_at=EXCLUDED.updated_at`,
      [
        access.householdId,
        productId,
        body.minimum.value,
        body.minimum.unit,
        body.target?.value ?? null,
        access.memberId,
        storageOperationId,
        eventAt,
      ],
    );
    const rule = (await queryRules(tx, access.householdId)).find((item) => item.productId === productId)!;
    const result = { rule };
    await commitOperation(tx, storageOperationId, access.householdId, result);
    return result;
  });
}

export async function deleteMinimumStockRule(
  db: Database,
  access: AccessContext,
  productId: string,
  body: DeleteMinimumStockRuleRequest,
): Promise<{ deleted: boolean; resolvedIntentIds: string[] }> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({ kind: "minimum_stock_rule_delete", productId, eventAt: body.eventAt ?? null });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as { deleted: boolean; resolvedIntentIds: string[] };
    await lockOperationKey(tx, householdRulesLock(access.householdId));
    await requireAccessibleProduct(tx, access.householdId, productId);

    const eventAt = body.eventAt ?? new Date().toISOString();
    await insertOperation(tx, storageOperationId, access, body.operationId, "minimum_stock_rule_delete", hash, eventAt);
    const deleted = await tx.query<{ product_id: string } & Record<string, unknown>>(
      `DELETE FROM shopping_minimum_rules
        WHERE household_id=$1 AND product_id=$2
        RETURNING product_id`,
      [access.householdId, productId],
    );
    const resolved = await tx.query<{ id: string } & Record<string, unknown>>(
      `UPDATE shopping_intents
          SET state='resolved', resolution='no_longer_needed', resolved_by_member_id=$3,
              resolve_operation_id=$4, resolved_at=$5, updated_at=$5
        WHERE household_id=$1 AND product_id=$2
          AND origin_kind='minimum_stock' AND state='active'
        RETURNING id`,
      [access.householdId, productId, access.memberId, storageOperationId, eventAt],
    );
    const result = {
      deleted: deleted.rows.length > 0,
      resolvedIntentIds: resolved.rows.map((row) => row.id),
    };
    await commitOperation(tx, storageOperationId, access.householdId, result);
    return result;
  });
}

function mergedStatus(statuses: readonly ConversionStatus[]): ConversionStatus {
  if (statuses.includes("incomplete")) return "incomplete";
  return statuses.includes("estimated") ? "estimated" : "exact";
}

interface MinimumNeed {
  productId: string;
  quantity: { value: number; unit: Unit } | null;
  unit: Unit;
  status: ConversionStatus;
  origin: JsonObject;
}

function deriveNeed(
  rule: MinimumStockRule,
  lots: readonly UsableStockLot[],
  preferredShoppingUnit: Unit | null,
  edges: readonly QuantityConversionEdge[],
  refresh: { operationId: string; eventAt: string },
): MinimumNeed | null {
  const coverageConversions = lots.filter(lot => !lot.checkDate).map((lot) => ({
    lot,
    conversion: convertQuantity(lot.remaining, rule.minimum.unit, [...edges]),
  }));
  const compatibleCoverage = coverageConversions.reduce(
    (sum, item) => sum + (item.conversion.output?.value ?? 0),
    0,
  );
  if (compatibleCoverage >= rule.minimum.value) return null;

  const hasIncompleteStock = lots.some(lot => lot.checkDate) || coverageConversions.some((item) => item.conversion.status === "incomplete");
  const target = rule.target ?? rule.minimum;
  const targetUnit = preferredShoppingUnit ?? rule.minimum.unit;
  const sourceQuantity = { value: target.value - compatibleCoverage, unit: rule.minimum.unit };
  let shoppingConversion: QuantityConversionResult | null = null;
  let quantity: MinimumNeed["quantity"] = null;
  let status: ConversionStatus = "incomplete";

  if (!hasIncompleteStock) {
    shoppingConversion = convertQuantity(sourceQuantity, targetUnit, [...edges]);
    if (shoppingConversion.output) quantity = shoppingConversion.output;
    status = mergedStatus([
      ...coverageConversions.map((item) => item.conversion.status),
      shoppingConversion.status,
    ]);
  }

  return {
    productId: rule.productId,
    quantity,
    unit: targetUnit,
    status,
    origin: {
      kind: "minimum_stock",
      rule: {
        minimum: rule.minimum,
        target: rule.target,
        updatedAt: rule.updatedAt,
      },
      coverage: {
        compatible: { value: compatibleCoverage, unit: rule.minimum.unit },
        lots: coverageConversions.map(({ lot, conversion }) => ({
          lotId: lot.lotId,
          remaining: lot.remaining,
          conversion,
        })),
      },
      shopping: {
        sourceQuantity,
        targetUnit,
        conversion: shoppingConversion,
      },
      refresh,
    },
  };
}

export async function refreshMinimumStockIntents(
  db: Database,
  access: AccessContext,
  body: RefreshMinimumStockRequest,
): Promise<MinimumStockRefreshResult> {
  const storageOperationId = operationStorageId(access.householdId, body.operationId);
  const hash = payloadHash({ kind: "minimum_stock_refresh", eventAt: body.eventAt ?? null });

  return db.transaction(async (tx) => {
    await lockOperationKey(tx, storageOperationId);
    const prior = await readExistingOperation(tx, access.householdId, body.operationId, hash);
    if (prior) return prior as MinimumStockRefreshResult;
    await lockOperationKey(tx, householdRulesLock(access.householdId));

    const eventAt = body.eventAt ?? new Date().toISOString();
    const rules = await queryRules(tx, access.householdId);
    const lots = await loadUsableStockLots(tx, access.householdId, rules.map((rule) => rule.productId));
    const needs: MinimumNeed[] = [];
    for (const rule of rules) {
      const settings = await loadProductConversionSettings(tx, access.householdId, rule.productId);
      const need = deriveNeed(
        rule,
        lots.filter((lot) => lot.productId === rule.productId),
        settings.preferences.preferredShoppingUnit,
        settings.edges,
        { operationId: body.operationId, eventAt },
      );
      if (need) needs.push(need);
    }

    const activeRows = await tx.query<{
      id: string;
      product_id: string;
    } & Record<string, unknown>>(
      `SELECT id, product_id
         FROM shopping_intents
        WHERE household_id=$1 AND origin_kind='minimum_stock' AND state='active'
        FOR UPDATE`,
      [access.householdId],
    );
    const activeByProduct = new Map(activeRows.rows.map((row) => [row.product_id, row.id]));
    const neededProducts = new Set(needs.map((need) => need.productId));
    const resolvedIntentIds = activeRows.rows
      .filter((row) => !neededProducts.has(row.product_id))
      .map((row) => row.id);

    await insertOperation(tx, storageOperationId, access, body.operationId, "minimum_stock_refresh", hash, eventAt);
    if (resolvedIntentIds.length > 0) {
      const placeholders = resolvedIntentIds.map((_, index) => `$${index + 5}`).join(",");
      await tx.query(
        `UPDATE shopping_intents
            SET state='resolved', resolution='no_longer_needed', resolved_by_member_id=$2,
                resolve_operation_id=$3, resolved_at=$4, updated_at=$4
          WHERE household_id=$1 AND origin_kind='minimum_stock' AND state='active'
            AND id IN (${placeholders})`,
        [access.householdId, access.memberId, storageOperationId, eventAt, ...resolvedIntentIds],
      );
    }

    for (const need of needs) {
      const existingId = activeByProduct.get(need.productId);
      if (existingId) {
        await tx.query(
          `UPDATE shopping_intents
              SET origin_json=$3::jsonb, quantity=$4, unit=$5, quantity_status=$6, updated_at=$7
            WHERE id=$1 AND household_id=$2`,
          [existingId, access.householdId, JSON.stringify(need.origin), need.quantity?.value ?? null, need.unit, need.status, eventAt],
        );
        continue;
      }
      const intentId = householdScopedId("shopping", access.householdId, `${body.operationId}:minimum:${need.productId}`);
      await tx.query(
        `INSERT INTO shopping_intents
          (id, household_id, create_operation_id, product_id, origin_kind, origin_json,
           quantity, unit, quantity_status, created_by_member_id, created_at, updated_at)
         VALUES($1,$2,$3,$4,'minimum_stock',$5::jsonb,$6,$7,$8,$9,$10,$10)`,
        [
          intentId,
          access.householdId,
          storageOperationId,
          need.productId,
          JSON.stringify(need.origin),
          need.quantity?.value ?? null,
          need.unit,
          need.status,
          access.memberId,
          eventAt,
        ],
      );
    }

    const intents = (await listShoppingIntents(tx, access.householdId)).filter((intent) => intent.origin.kind === "minimum_stock");
    const result: MinimumStockRefreshResult = { intents, resolvedIntentIds };
    await commitOperation(tx, storageOperationId, access.householdId, result);
    return result;
  });
}
