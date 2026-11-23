import { createHash } from "node:crypto";
import type { PurchaseLine, Quantity, ReceiptLineCandidate } from "@groceries/domain";
import { LEGACY_HOUSEHOLD_ID } from "../household/accessContext.js";
import type { DatabaseSession } from "../db/client.js";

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

export function normalizeProductAliasLabel(value: string): string {
  return value
    .replace(/[Ää]/g, "ae")
    .replace(/[Öö]/g, "oe")
    .replace(/[Üü]/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/ẞ/g, "SS")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeRetailerScope(value: string): string {
  const normalized = normalizeProductAliasLabel(value);
  if (normalized === "e center" || normalized.startsWith("e center ")) return "e center";
  if (normalized === "kaufland" || normalized.startsWith("kaufland ")) return "kaufland";
  if (normalized === "edeka" || normalized.startsWith("edeka ")) return "edeka";
  return normalized;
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

export function provisionalProductId(storeName: string, rawLabel: string): string {
  const scope = normalizeRetailerScope(storeName);
  const label = normalizeProductAliasLabel(rawLabel);
  return `ocr:${createHash("sha256").update(`${scope}\0${label}`).digest("hex").slice(0, 20)}`;
}

function rowPackageSignature(row: {
  package_signature?: string;
  package_quantity: number | string | null;
  package_unit: Quantity["unit"] | null;
}): string {
  if (row.package_signature) return row.package_signature;
  if (row.package_quantity === null || !row.package_unit) return "";
  return productPackageSignature({ value: Number(row.package_quantity), unit: row.package_unit });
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
  const normalizedStoreName = normalizeRetailerScope(storeName);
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
    if (rejectedMappings.get(key)?.has(alias.product_id)) continue;
    addMapping(aliasMappings, key, alias.product_id);
  }

  const unresolvedKeys = new Set(
    stockLines
      .map((line) => aliasKey(storeName, line.rawText, productPackageSignature(line.packageQuantity)))
      .filter((key) => !aliasMappings.has(key)),
  );
  const historyMappings = new Map<string, Set<string>>();

  if (unresolvedKeys.size > 0) {
    const history = await db.query<HistoricalLineRow>(
      `SELECT p.store_name, pl.raw_text, pl.product_id, pl.package_quantity, pl.package_unit
         FROM purchases p
         JOIN purchase_lines pl ON pl.purchase_id=p.id
        WHERE lower(trim(p.store_name))=lower(trim($1)) AND p.household_id=$2
          AND pl.role='stock' AND pl.product_id IS NOT NULL
          AND pl.product_id NOT LIKE 'ocr:%' AND pl.product_id NOT LIKE 'fixture:%'
        ORDER BY p.purchased_at DESC, p.created_at DESC, pl.sequence`,
      [storeName, householdId],
    );

    for (const line of history.rows) {
      if (normalizeRetailerScope(line.store_name) !== normalizedStoreName) continue;
      const key = aliasKey(line.store_name, line.raw_text, rowPackageSignature(line));
      if (rejectedMappings.get(key)?.has(line.product_id)) continue;
      if (unresolvedKeys.has(key)) addMapping(historyMappings, key, line.product_id);
    }
  }

  const resolvedLines = lines.map((line) => {
    if (line.role !== "stock" || !line.productId || !isProvisionalProductId(line.productId)) return line;
    const key = aliasKey(storeName, line.rawText, productPackageSignature(line.packageQuantity));
    const aliasProducts = aliasMappings.get(key);
    const historicalProducts = historyMappings.get(key);
    const matches = aliasProducts ?? historicalProducts;
    if (!matches || matches.size !== 1) return line;
    const productResolution = aliasProducts ? "retailer_alias" as const : "receipt_history" as const;
    return {
      ...line,
      productId: [...matches][0],
      productResolution,
    };
  });

  const eligibleCount = stockLines.filter((line) => {
    const key = aliasKey(storeName, line.rawText, productPackageSignature(line.packageQuantity));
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
  const normalizedStoreName = normalizeRetailerScope(storeName);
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
  const normalizedStoreName = normalizeRetailerScope(storeName);
  if (!normalizedStoreName) return;

  const confirmedMappings = new Map<string, { line: PurchaseLine; productIds: Set<string>; signature: string; label: string }>();
  for (const line of lines) {
    if (line.role !== "stock" || !line.productId || isProvisionalProductId(line.productId)) continue;
    const label = normalizeProductAliasLabel(line.rawText);
    if (!label) continue;
    const signature = productPackageSignature(line.packageQuantity);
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
      [householdId, normalizedStoreName, mapping.label, mapping.signature, productId],
    );
  }
}
