import { createHash } from "node:crypto";
import { normalizeProductAliasLabel, normalizeRetailerScope, parsePackageLabel, productAliasScope } from "@groceries/domain";
import type { PurchaseLine, Quantity, ReceiptLineCandidate } from "@groceries/domain";
import { LEGACY_HOUSEHOLD_ID } from "../household/accessContext.js";
import type { DatabaseSession } from "../db/client.js";

export { normalizeProductAliasLabel, normalizeRetailerScope, provisionalProductId } from "@groceries/domain";

interface AliasRow extends Record<string, unknown> {
  store_name: string | null;
  normalized_store_name: string | null;
  raw_label: string;
  normalized_label: string | null;
  product_id: string;
  package_signature: string;
  package_quantity: number | string | null;
  package_unit: Quantity["unit"] | null;
}

interface HistoricalLineRow extends Record<string, unknown> {
  store_name: string;
  raw_text: string;
  product_id: string;
  package_quantity: number | string | null;
  package_unit: Quantity["unit"] | null;
}

interface RejectionRow extends Record<string, unknown> {
  normalized_store_name: string;
  normalized_label: string;
  product_id: string;
  package_signature: string;
}

export function productPackageSignature(quantity?: Quantity | null): string {
  if (!quantity || !Number.isFinite(quantity.value) || quantity.value <= 0) return "";

  const normalized = quantity.unit === "kg" || quantity.unit === "l"
    ? quantity.value * 1000
    : quantity.value;
  const dimension = quantity.unit === "g" || quantity.unit === "kg"
    ? "mass"
    : quantity.unit === "ml" || quantity.unit === "l"
      ? "volume"
      : "count";

  return `${dimension}:${Number(normalized.toPrecision(12))}`;
}

// A total-only alias cannot establish a pack count. Use explicit receipt
// structure only when it agrees with the reviewed quantity.
function receiptSignature(rawText: string, quantity?: Quantity): string {
  const total = productPackageSignature(quantity);
  if (!total) return "";
  const pack = parsePackageLabel(rawText, "receipt");
  return pack?.count && productPackageSignature(pack.total) === total ? `${total}:pack:${pack.count}` : total;
}

// Rejections retain their original shop + label + total scope, including
// decisions recorded before pack counts were part of positive matches.
function rejectionScope(key: string): string {
  return key.replace(/:pack:\d+$/, "");
}

function rowPackageSignature(row: {
  package_signature?: string;
  raw_text?: string;
  package_quantity: number | string | null;
  package_unit: Quantity["unit"] | null;
}): string {
  if (row.package_signature) return row.package_signature;
  if (row.package_quantity === null || !row.package_unit) return "";
  return receiptSignature(row.raw_text ?? "", { value: Number(row.package_quantity), unit: row.package_unit });
}

function addMapping(map: Map<string, Set<string>>, key: string, productId: string) {
  const productIds = map.get(key) ?? new Set<string>();
  productIds.add(productId);
  map.set(key, productIds);
}

function isProvisionalProductId(productId: string): boolean {
  return productId.startsWith("ocr:") || productId.startsWith("fixture:");
}

function aliasKey(storeName: string, rawLabel: string, packageSignature: string): string {
  return `${normalizeRetailerScope(storeName)}\0${normalizeProductAliasLabel(rawLabel)}\0${packageSignature}`;
}

export async function resolveProductAliases(
  db: DatabaseSession,
  storeName: string,
  lines: ReceiptLineCandidate[],
  householdId = LEGACY_HOUSEHOLD_ID,
): Promise<ReceiptLineCandidate[]> {
  return (await resolveProductAliasesWithStats(db, storeName, lines, householdId)).lines;
}

export interface ProductAliasResolution {
  lines: ReceiptLineCandidate[];
  eligibleCount: number;
  hitCount: number;
}

export async function resolveProductAliasesWithStats(
  db: DatabaseSession,
  storeName: string,
  lines: ReceiptLineCandidate[],
  householdId = LEGACY_HOUSEHOLD_ID,
): Promise<ProductAliasResolution> {
  const normalizedStoreName = productAliasScope(storeName);
  const stockLines = lines.filter(
    (line) => line.role === "stock" && line.productId && isProvisionalProductId(line.productId),
  );
  if (!normalizedStoreName || stockLines.length === 0) {
    return { lines, eligibleCount: 0, hitCount: 0 };
  }

  const rejections = await db.query<RejectionRow>(
    `SELECT normalized_store_name, normalized_label, product_id, package_signature
       FROM product_alias_rejections
      WHERE household_id=$1 AND normalized_store_name=$2
      ORDER BY rejected_at DESC, id DESC`,
    [householdId, normalizedStoreName],
  );
  const rejectedMappings = new Map<string, Set<string>>();
  for (const rejection of rejections.rows) {
    const key = `${rejection.normalized_store_name}\0${rejection.normalized_label}\0${rejection.package_signature}`;
    addMapping(rejectedMappings, key, rejection.product_id);
  }

  const aliases = await db.query<AliasRow>(
    `SELECT store_name, normalized_store_name, raw_label, normalized_label, product_id,
            package_signature, package_quantity, package_unit
       FROM product_aliases
      WHERE household_id=$1
        AND (normalized_store_name=$2 OR normalized_store_name IS NULL)
      ORDER BY confirmed_at DESC, id DESC`,
    [householdId, normalizedStoreName],
  );

  const aliasMappings = new Map<string, Set<string>>();
  for (const alias of aliases.rows) {
    const aliasStoreName = alias.normalized_store_name ?? normalizeRetailerScope(alias.store_name ?? "");
    if (aliasStoreName !== normalizedStoreName) continue;
    const label = alias.normalized_label ?? normalizeProductAliasLabel(alias.raw_label);
    if (!label || isProvisionalProductId(alias.product_id)) continue;
    const key = `${normalizedStoreName}\0${label}\0${rowPackageSignature(alias)}`;
    if (rejectedMappings.get(rejectionScope(key))?.has(alias.product_id)) continue;
    addMapping(aliasMappings, key, alias.product_id);
  }

  const historyKeys = new Set(
    stockLines
      .map((line) => aliasKey(storeName, line.rawText, receiptSignature(line.rawText, line.packageQuantity)))
      .filter((key) => (aliasMappings.get(key)?.size ?? 0) <= 1),
  );
  const historyMappings = new Map<string, Set<string>>();

  if (historyKeys.size > 0) {
    const history = await db.query<HistoricalLineRow>(
      `SELECT DISTINCT p.store_name, pl.raw_text, pl.product_id, pl.package_quantity, pl.package_unit
         FROM purchases p
         JOIN purchase_lines pl ON pl.purchase_id=p.id
        WHERE lower(trim(p.store_name))=lower(trim($1)) AND p.household_id=$2
          AND pl.role='stock' AND pl.product_id IS NOT NULL
          AND pl.product_id NOT LIKE 'ocr:%' AND pl.product_id NOT LIKE 'fixture:%'`,
      [storeName, householdId],
    );

    for (const line of history.rows) {
      if (normalizeRetailerScope(line.store_name) !== normalizedStoreName) continue;
      const key = aliasKey(line.store_name, line.raw_text, rowPackageSignature(line));
      if (rejectedMappings.get(rejectionScope(key))?.has(line.product_id)) continue;
      if (historyKeys.has(key)) addMapping(historyMappings, key, line.product_id);
    }
  }

  const resolvedLines = lines.map((line) => {
    if (line.role !== "stock" || !line.productId || !isProvisionalProductId(line.productId)) return line;
    const key = aliasKey(storeName, line.rawText, receiptSignature(line.rawText, line.packageQuantity));
    const aliasProducts = aliasMappings.get(key);
    const historicalProducts = historyMappings.get(key);
    // Even one confirmed alias can disagree with the exact shop's history.
    const matches = new Set([...(aliasProducts ?? []), ...(historicalProducts ?? [])]);
    if (matches.size !== 1) return line;
    const productResolution = aliasProducts ? "retailer_alias" as const : "receipt_history" as const;
    return {
      ...line,
      productId: [...matches][0],
      productResolution,
    };
  });

  const eligibleCount = stockLines.filter((line) => {
    const key = aliasKey(storeName, line.rawText, receiptSignature(line.rawText, line.packageQuantity));
    return (aliasMappings.get(key)?.size ?? 0) > 0 || (historyMappings.get(key)?.size ?? 0) > 0;
  }).length;
  const hitCount = resolvedLines.filter(
    (line) => line.productResolution === "retailer_alias" || line.productResolution === "receipt_history",
  ).length;
  return { lines: resolvedLines, eligibleCount, hitCount };
}

export async function recordProductAliasRejection(
  tx: DatabaseSession,
  storeName: string,
  line: Pick<ReceiptLineCandidate, "id" | "rawText" | "packageQuantity">,
  productId: string,
  rejectedAt: string,
  sourceDraftId: string,
  householdId = LEGACY_HOUSEHOLD_ID,
): Promise<void> {
  const normalizedStoreName = productAliasScope(storeName);
  const normalizedLabel = normalizeProductAliasLabel(line.rawText);
  if (!normalizedStoreName || !normalizedLabel || isProvisionalProductId(productId)) return;

  const signature = productPackageSignature(line.packageQuantity);
  const rejectionId = `alias-rejection:${createHash("sha256")
    .update(`${householdId}\0${normalizedStoreName}\0${normalizedLabel}\0${signature}\0${productId}`)
    .digest("hex")
    .slice(0, 24)}`;

  await tx.query(
    `INSERT INTO product_alias_rejections
      (id, household_scope, household_id, store_name, normalized_store_name, raw_label, normalized_label,
       product_id, rejected_at, package_signature, package_quantity, package_unit,
       source_draft_id, source_line_id)
     VALUES($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (household_scope, normalized_store_name, normalized_label, package_signature, product_id)
     DO UPDATE SET store_name=EXCLUDED.store_name,
                   raw_label=EXCLUDED.raw_label,
                   rejected_at=EXCLUDED.rejected_at,
                   package_quantity=EXCLUDED.package_quantity,
                   package_unit=EXCLUDED.package_unit,
                   source_draft_id=EXCLUDED.source_draft_id,
                   source_line_id=EXCLUDED.source_line_id`,
    [
      rejectionId,
      householdId,
      storeName,
      normalizedStoreName,
      line.rawText,
      normalizedLabel,
      productId,
      rejectedAt,
      signature,
      line.packageQuantity?.value ?? null,
      line.packageQuantity?.unit ?? null,
      sourceDraftId,
      line.id,
    ],
  );
}

export async function learnProductAliases(
  tx: DatabaseSession,
  storeName: string,
  lines: PurchaseLine[],
  confirmedAt: string,
  householdId = LEGACY_HOUSEHOLD_ID,
): Promise<void> {
  const normalizedStoreName = productAliasScope(storeName);
  if (!normalizedStoreName) return;

  const confirmedMappings = new Map<string, { line: PurchaseLine; productIds: Set<string>; signature: string; label: string }>();
  for (const line of lines) {
    if (line.role !== "stock" || !line.productId || isProvisionalProductId(line.productId)) continue;
    const label = normalizeProductAliasLabel(line.rawText);
    if (!label) continue;
    const signature = receiptSignature(line.rawText, line.packageQuantity);
    const key = `${normalizedStoreName}\0${label}\0${signature}`;
    const mapping = confirmedMappings.get(key) ?? { line, productIds: new Set<string>(), signature, label };
    mapping.productIds.add(line.productId);
    confirmedMappings.set(key, mapping);
  }

  for (const mapping of confirmedMappings.values()) {
    if (mapping.productIds.size !== 1) continue;
    const productId = [...mapping.productIds][0];
    if (!productId) continue;
    const aliasId = `alias:${createHash("sha256")
      .update(`${householdId}\0${normalizedStoreName}\0${mapping.label}\0${mapping.signature}`)
      .digest("hex")
      .slice(0, 24)}`;

    await tx.query(
      `INSERT INTO product_aliases
        (id, household_scope, household_id, store_name, normalized_store_name, raw_label, normalized_label,
         product_id, confirmed_at, package_signature, package_quantity, package_unit)
       VALUES($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (household_scope, normalized_store_name, normalized_label, package_signature)
       WHERE normalized_store_name IS NOT NULL AND normalized_label IS NOT NULL
       DO UPDATE SET store_name=EXCLUDED.store_name,
                     raw_label=EXCLUDED.raw_label,
                     product_id=EXCLUDED.product_id,
                     confirmed_at=EXCLUDED.confirmed_at,
                     package_quantity=EXCLUDED.package_quantity,
                     package_unit=EXCLUDED.package_unit`,
      [
        aliasId,
        householdId,
        storeName,
        normalizedStoreName,
        mapping.line.rawText,
        mapping.label,
        productId,
        confirmedAt,
        mapping.signature,
        mapping.line.packageQuantity?.value ?? null,
        mapping.line.packageQuantity?.unit ?? null,
      ],
    );

    await tx.query(
      `DELETE FROM product_alias_rejections
        WHERE household_id=$1
          AND normalized_store_name=$2
          AND normalized_label=$3
          AND package_signature=$4
          AND product_id=$5`,
      [householdId, normalizedStoreName, mapping.label, rejectionScope(mapping.signature), productId],
    );
  }
}

// Suggestions are displayed for explicit review only. Never use this
// comparison to resolve an alias, derive a product ID or change a price.
function similarLabel(left: string, right: string): boolean {
  const a = left.replaceAll(" ", "");
  const b = right.replaceAll(" ", "");
  if (Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > 1) return false;
  // Preserve all numbers, decimal boundaries and any following units.
  if (left.match(/\d.*/)?.[0] !== right.match(/\d.*/)?.[0]) return false;
  if (a === b) return true;
  let i = 0;
  while (a[i] === b[i]) i++;
  // Exactly one substitution, insertion or deletion, with no edit matrix.
  return a.slice(i + Number(a.length >= b.length)) === b.slice(i + Number(b.length >= a.length));
}

export async function suggestReceiptAliases(
  db: DatabaseSession,
  householdId: string,
  storeName: string,
  lines: ReceiptLineCandidate[],
): Promise<void> {
  const store = productAliasScope(storeName);
  const pending = lines.filter((line) => line.role === "stock" && line.confirmationState !== "confirmed"
    && line.productId?.startsWith("ocr:") && !/^pf.*artikel$/iu.test(line.rawText.replace(/\s+/g, ""))
    && normalizeProductAliasLabel(line.rawText).replaceAll(" ", "").length >= 8);
  if (!store || !pending.length) return;

  // Fetch one bounded retailer slice per draft. A partial slice could hide
  // a conflicting match or rejection, so skip suggestions on overflow.
  const mappings = await db.query<{
    normalized_label: string; product_id: string; package_signature: string; rejected: boolean;
  } & Record<string, unknown>>(
    `SELECT a.normalized_label, a.product_id, a.package_signature, false AS rejected
       FROM product_aliases a JOIN products p ON p.id=a.product_id
      WHERE a.household_id=$1 AND a.normalized_store_name=$2 AND a.normalized_label IS NOT NULL
        AND (p.owner_household_id IS NULL OR p.owner_household_id=$1)
      UNION ALL
     SELECT normalized_label, product_id, package_signature, true AS rejected
       FROM product_alias_rejections
      WHERE household_id=$1 AND normalized_store_name=$2
      LIMIT 501`, [householdId, store],
  );
  if (mappings.rows.length > 500) return;
  for (const line of pending) {
    const label = normalizeProductAliasLabel(line.rawText);
    const signature = receiptSignature(line.rawText, line.packageQuantity);
    const matches = new Set<string>();
    for (const entry of mappings.rows) {
      if (entry.package_signature !== (entry.rejected ? rejectionScope(signature) : signature) || !similarLabel(label, entry.normalized_label)) continue;
      if (entry.rejected || entry.normalized_label === label || isProvisionalProductId(entry.product_id)) {
        matches.clear();
        break;
      }
      matches.add(entry.product_id);
      if (matches.size > 1) break;
    }
    if (matches.size === 1) line.suggestedProductId = [...matches][0];
  }
}
