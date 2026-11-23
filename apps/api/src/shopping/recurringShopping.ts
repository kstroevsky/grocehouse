import type { DatabaseSession } from "../db/client.js";

const DAY_MS = 24 * 60 * 60 * 1000;

interface HistoricalProductRow extends Record<string, unknown> {
  purchase_id: string;
  store_name: string;
  purchased_at: string | Date;
  product_id: string;
  product_name: string;
  line_count: number | string;
}

interface ActiveIntentRow extends Record<string, unknown> {
  id: string;
  product_id: string;
}

export interface RecurringShoppingPurchaseEvidence {
  purchaseId: string;
  storeName: string;
  purchasedAt: string;
  lineCount: number;
}

export interface RecurringShoppingCoPurchaseEvidence {
  productId: string;
  productName: string;
  pairSessionCount: number;
  support: number;
  confidence: number;
  lift: number;
  sourcePurchaseIds: string[];
}

export interface RecurringShoppingSuggestion {
  productId: string;
  productName: string;
  activeShoppingIntentIds: string[];
  evidence: {
    method: "confirmed_purchase_history_v1";
    purchaseLineCount: number;
    shoppingSessionCount: number;
    totalShoppingSessionCount: number;
    support: number;
    purchases: RecurringShoppingPurchaseEvidence[];
    intervalDays: number[];
    typicalIntervalDays: number | null;
    lastPurchasedAt: string;
    nextExpectedAt: string | null;
    asOf: string;
    daysSinceLastPurchase: number;
    elapsedToTypicalIntervalRatio: number | null;
    timingStatus: "due" | "upcoming" | "insufficient_interval";
    coPurchases: RecurringShoppingCoPurchaseEvidence[];
  };
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function round(value: number, precision = 6): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export async function listRecurringShoppingSuggestions(
  db: DatabaseSession,
  householdId: string,
  asOf = new Date(),
): Promise<RecurringShoppingSuggestion[]> {
  const history = await db.query<HistoricalProductRow>(
    `SELECT purchase.id AS purchase_id,
            purchase.store_name,
            purchase.purchased_at,
            line.product_id,
            product.display_name AS product_name,
            count(line.id)::int AS line_count
       FROM purchases purchase
       JOIN purchase_lines line ON line.purchase_id=purchase.id
       JOIN products product ON product.id=line.product_id
      WHERE purchase.household_id=$1
        AND purchase.purchased_at <= $2
        AND line.role='stock'
        AND line.product_id IS NOT NULL
      GROUP BY purchase.id, purchase.store_name, purchase.purchased_at,
               line.product_id, product.display_name
      ORDER BY purchase.purchased_at, purchase.id, line.product_id`,
    [householdId, asOf.toISOString()],
  );

  if (history.rows.length === 0) return [];

  const activeIntents = await db.query<ActiveIntentRow>(
    `SELECT id, product_id
       FROM shopping_intents
      WHERE household_id=$1 AND state='active'
      ORDER BY created_at, id`,
    [householdId],
  );

  const activeIntentIdsByProduct = new Map<string, string[]>();
  for (const intent of activeIntents.rows) {
    const ids = activeIntentIdsByProduct.get(intent.product_id) ?? [];
    ids.push(intent.id);
    activeIntentIdsByProduct.set(intent.product_id, ids);
  }

  const purchasesByProduct = new Map<string, HistoricalProductRow[]>();
  const productsByPurchase = new Map<string, Set<string>>();
  const productNames = new Map<string, string>();

  for (const row of history.rows) {
    const productRows = purchasesByProduct.get(row.product_id) ?? [];
    productRows.push(row);
    purchasesByProduct.set(row.product_id, productRows);

    const purchaseProducts = productsByPurchase.get(row.purchase_id) ?? new Set<string>();
    purchaseProducts.add(row.product_id);
    productsByPurchase.set(row.purchase_id, purchaseProducts);
    productNames.set(row.product_id, row.product_name);
  }

  const totalShoppingSessionCount = productsByPurchase.size;
  const suggestions: RecurringShoppingSuggestion[] = [];

  for (const [productId, rows] of purchasesByProduct) {
    if (rows.length < 2) continue;

    const purchases = rows.map((row) => ({
      purchaseId: row.purchase_id,
      storeName: row.store_name,
      purchasedAt: iso(row.purchased_at),
      lineCount: Number(row.line_count),
    }));
    const purchaseTimes = purchases.map((purchase) => Date.parse(purchase.purchasedAt));
    const intervalDays = purchaseTimes.slice(1).map((time, index) => round((time - purchaseTimes[index]!) / DAY_MS, 3));
    const positiveIntervals = intervalDays.filter((days) => days > 0);
    const typicalIntervalDays = median(positiveIntervals);
    const lastPurchase = purchases[purchases.length - 1]!;
    const lastPurchasedAt = lastPurchase.purchasedAt;
    const lastPurchaseTime = Date.parse(lastPurchasedAt);
    const daysSinceLastPurchase = round(Math.max(0, asOf.getTime() - lastPurchaseTime) / DAY_MS, 3);
    const nextExpectedTime = typicalIntervalDays === null
      ? null
      : lastPurchaseTime + typicalIntervalDays * DAY_MS;
    const nextExpectedAt = nextExpectedTime === null ? null : new Date(nextExpectedTime).toISOString();
    const elapsedToTypicalIntervalRatio = typicalIntervalDays === null
      ? null
      : round(daysSinceLastPurchase / typicalIntervalDays);

    const pairPurchases = new Map<string, string[]>();
    for (const purchase of purchases) {
      for (const otherProductId of productsByPurchase.get(purchase.purchaseId) ?? []) {
        if (otherProductId === productId) continue;
        const ids = pairPurchases.get(otherProductId) ?? [];
        ids.push(purchase.purchaseId);
        pairPurchases.set(otherProductId, ids);
      }
    }

    const shoppingSessionCount = purchases.length;
    const productSupport = shoppingSessionCount / totalShoppingSessionCount;
    const coPurchases = [...pairPurchases.entries()].map(([otherProductId, sourcePurchaseIds]) => {
      const otherSessionCount = purchasesByProduct.get(otherProductId)?.length ?? 0;
      const pairSessionCount = sourcePurchaseIds.length;
      const support = pairSessionCount / totalShoppingSessionCount;
      const confidence = pairSessionCount / shoppingSessionCount;
      const otherSupport = otherSessionCount / totalShoppingSessionCount;
      return {
        productId: otherProductId,
        productName: productNames.get(otherProductId) ?? otherProductId,
        pairSessionCount,
        support: round(support),
        confidence: round(confidence),
        lift: round(support / (productSupport * otherSupport)),
        sourcePurchaseIds,
      };
    }).sort((left, right) =>
      right.pairSessionCount - left.pairSessionCount
      || left.productName.localeCompare(right.productName)
      || left.productId.localeCompare(right.productId));

    suggestions.push({
      productId,
      productName: productNames.get(productId) ?? productId,
      activeShoppingIntentIds: activeIntentIdsByProduct.get(productId) ?? [],
      evidence: {
        method: "confirmed_purchase_history_v1",
        purchaseLineCount: purchases.reduce((sum, purchase) => sum + purchase.lineCount, 0),
        shoppingSessionCount,
        totalShoppingSessionCount,
        support: round(productSupport),
        purchases: [...purchases].reverse(),
        intervalDays,
        typicalIntervalDays: typicalIntervalDays === null ? null : round(typicalIntervalDays, 3),
        lastPurchasedAt,
        nextExpectedAt,
        asOf: asOf.toISOString(),
        daysSinceLastPurchase,
        elapsedToTypicalIntervalRatio,
        timingStatus: typicalIntervalDays === null
          ? "insufficient_interval"
          : asOf.getTime() >= nextExpectedTime!
            ? "due"
            : "upcoming",
        coPurchases,
      },
    });
  }

  return suggestions.sort((left, right) =>
    left.productName.localeCompare(right.productName)
    || left.productId.localeCompare(right.productId));
}
