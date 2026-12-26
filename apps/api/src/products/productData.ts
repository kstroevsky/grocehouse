import { globalGtin } from "@groceries/contracts";
import { normalizeQuantity, packageDeclarations, type Quantity } from "@groceries/domain";

export { globalGtin, normalizeGtin } from "@groceries/contracts";
export type { BarcodeType } from "@groceries/contracts";

type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const OPEN_FOOD_FACTS_SEARCH_CACHE_PROVIDER = "openfoodfacts_search_v5";
const OPEN_FOOD_FACTS_BASE = "https://world.openfoodfacts.org";
const OPEN_FOOD_FACTS_SEARCH_BASE = "https://search.openfoodfacts.org";
const OPEN_PRICES_BASE = "https://prices.openfoodfacts.org/api/v1";
const USDA_BASE = "https://api.nal.usda.gov/fdc/v1";
const KEENABLE_SEARCH_URL = "https://api.keenable.ai/v1/search/public";
const KEENABLE_FETCH_URL = "https://api.keenable.ai/v1/fetch/public";
const REQUEST_TIMEOUT_MS = 8_000;
const WEB_SOURCE_LIMIT = 3;
const WEB_CONTENT_MAX_CHARS = 12_000;
const WEB_SOURCE_URL_MAX_CHARS = 2_048;
const WEB_SOURCE_METADATA_MAX_CHARS = 500;

interface OpenFoodFactsResponse {
  code?: string;
  status?: number | string;
  result?: { id?: string };
  product?: Record<string, unknown>;
}

interface OpenFoodFactsSearchResponse {
  hits?: Record<string, unknown>[];
}

// An incompatible response needs manual review. Retrying it as a network
// failure can otherwise block the ordered mobile outbox indefinitely.
export class ProductIdentityError extends Error {
  readonly statusCode = 422;
}

export interface OpenFoodFactsProduct {
  barcode: string;
  displayName: string;
  brand?: string;
  marketTags?: string[];
  quantityText?: string;
  packageQuantity?: Quantity;
  ingredients?: string;
  ingredientLanguage?: string;
  traces?: string;
  traceTags?: string[];
  labelClaims?: string;
  allergens?: string;
  allergenTags?: string[];
  nutriments?: Record<string, unknown>;
  imageUrl?: string;
  categories?: string[];
  nutriScore?: string;
  novaGroup?: number;
  lastModified?: string;
}

export interface OpenPriceObservation {
  id: string;
  productCode?: string;
  productName?: string;
  price: number;
  currency: string;
  date?: string;
  pricePer?: string;
  receiptQuantity?: number;
  storeName?: string;
  location?: Record<string, unknown>;
  proof?: Record<string, unknown>;
}

export interface UsdaFoodCandidate {
  fdcId: number;
  description: string;
  dataType: string;
  foodCategory?: string;
  score?: number;
}

export interface ExactWebProductFact {
  fieldName: string;
  value: unknown;
}

export interface ExactWebProductSource {
  url: string;
  title?: string;
  sourceDate?: string;
  facts: ExactWebProductFact[];
}

function userAgent(): string {
  const contact = process.env.OPENFOODFACTS_CONTACT?.trim();
  return contact
    ? `GroceriesOwnApp/0.1.0 (${contact})`
    : "GroceriesOwnApp/0.1.0";
}

function requestOptions(): RequestInit {
  return {
    headers: { "User-Agent": userAgent(), Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
}

function keenableRequestOptions(): RequestInit {
  return {
    headers: {
      "User-Agent": userAgent(),
      Accept: "application/json",
      "content-type": "application/json",
      "X-Keenable-Title": "Grocehouse exact product enrichment",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function labelText(value: unknown): string | undefined {
  const text = stringValue(value);
  return text && !/^(?:[a-z]{2}:)?(?:unknown|unbekannt|inconnu|n\/a)$/i.test(text) ? text : undefined;
}

function labelTags(value: unknown): string[] | undefined {
  const tags = stringArray(value)?.filter(tag => labelText(tag));
  return tags?.length ? tags : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === "string");
  return strings.length > 0 ? strings : undefined;
}

function recordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = objectValue(item);
    return record ? [record] : [];
  });
}

function boundedStringValue(value: unknown, maxChars: number): string | undefined {
  const text = stringValue(value);
  return text && text.length <= maxChars ? text : undefined;
}

function textValue(value: unknown): string | undefined {
  return stringValue(value) ?? stringArray(value)?.join(", ");
}

function httpUrl(value: unknown): string | undefined {
  const raw = stringValue(value);
  if (!raw || raw.length > WEB_SOURCE_URL_MAX_CHARS) return undefined;
  try {
    const url = new URL(raw);
    if (url.username || url.password || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function cleanWebFactText(value: string): string | undefined {
  const cleaned = value
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned && cleaned.length <= 500 ? cleaned : undefined;
}

function labeledWebFact(content: string, labels: string[]): string | undefined {
  const normalizedLabels = new Set(labels.map((label) => label.toLocaleLowerCase("en-US")));
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*(?:[-*#]+\s*)/, "").replace(/\*\*/g, "").trim();
    if (!line) continue;

    const cells = line.split("|").map((cell) => cell.trim()).filter(Boolean);
    if (cells.length >= 2 && normalizedLabels.has(cells[0]!.toLocaleLowerCase("en-US"))) {
      const value = cleanWebFactText(cells[1]!);
      if (value) return value;
    }

    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const label = line.slice(0, separator).trim().toLocaleLowerCase("en-US");
    if (!normalizedLabels.has(label)) continue;
    const value = cleanWebFactText(line.slice(separator + 1));
    if (value) return value;
  }
  return undefined;
}

function packageQuantityFromText(value: string | undefined): Quantity | undefined {
  if (!value) return undefined;
  const match = value.match(/^\s*(\d+(?:[.,]\d+)?)\s*(kg|g|ml|l)\s*$/i);
  if (!match) return undefined;
  const amount = Number(match[1]!.replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  return { value: amount, unit: match[2]!.toLocaleLowerCase("en-US") as Quantity["unit"] };
}

function packCountFromText(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = value.match(/^(\d{1,3})(?:\s*(?:pack|packs|pieces|pcs|stück|stueck))?$/i);
  if (!match) return undefined;
  const count = Number(match[1]);
  return Number.isInteger(count) && count > 0 && count <= 100 ? count : undefined;
}

function nutrientValue(raw: string, unit: "g" | "kcal"): number | undefined {
  const unitPattern = unit === "kcal" ? "kcal" : "g";
  const match = raw.match(new RegExp(`(\\d+(?:[.,]\\d+)?)\\s*${unitPattern}\\b`, "i"));
  if (!match) return undefined;
  const value = Number(match[1]!.replace(",", "."));
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nutrimentField(label: string): { fieldName: string; unit: "g" | "kcal" } | undefined {
  const normalized = label.toLocaleLowerCase("en-US");
  if (/\b(?:energy|calories|energie|brennwert)\b/.test(normalized)) return { fieldName: "energy-kcal_100g", unit: "kcal" };
  if (/\b(?:protein|proteins|eiweiß|eiweiss)\b/.test(normalized)) return { fieldName: "proteins_100g", unit: "g" };
  if (/\b(?:fat|fett)\b/.test(normalized)) return { fieldName: "fat_100g", unit: "g" };
  if (/\b(?:carbohydrate|carbohydrates|carbs|kohlenhydrate)\b/.test(normalized)) return { fieldName: "carbohydrates_100g", unit: "g" };
  return undefined;
}

function extractPer100gNutriments(content: string): Record<string, number> | undefined {
  const nutriments: Record<string, number> = {};
  const lines = content.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!/100\s*g\b/i.test(line)) continue;

    const headerCells = line.split("|").map((cell) => cell.trim()).filter(Boolean);
    const per100Index = headerCells.findIndex((cell) => /100\s*g\b/i.test(cell));
    if (headerCells.length >= 2 && per100Index > 0) {
      for (const row of lines.slice(index + 1, index + 12)) {
        if (!row.includes("|")) break;
        const cells = row.split("|").map((cell) => cell.trim()).filter(Boolean);
        if (cells.some((cell) => /^:?-{3,}:?$/.test(cell))) continue;
        const nutrient = nutrimentField(cells[0] ?? "");
        const rawValue = cells[per100Index];
        if (!nutrient || !rawValue) continue;
        const value = nutrientValue(rawValue, nutrient.unit);
        if (value !== undefined) nutriments[nutrient.fieldName] = value;
      }
    }

    const nutrient = nutrimentField(line);
    if (nutrient) {
      const value = nutrientValue(line, nutrient.unit);
      if (value !== undefined) nutriments[nutrient.fieldName] = value;
    }
  }

  return Object.keys(nutriments).length > 0 ? nutriments : undefined;
}

export function sameTradeItem(value: string, expected: string): boolean {
  try {
    return globalGtin(value) === globalGtin(expected);
  } catch {
    return false;
  }
}

function contentContainsExactGtin(content: string, expectedBarcode: string): boolean {
  let found = false;
  for (const candidate of content.match(/\d(?:[ \t-]?\d){7,17}/g) ?? []) {
    try {
      const code = globalGtin(candidate);
      if (code !== expectedBarcode) return false;
      found = true;
    } catch {
      // Numeric text alone is not product evidence.
    }
  }
  return found;
}

function extractExactWebFacts(content: string): ExactWebProductFact[] {
  const productName = labeledWebFact(content, ["product name", "produktname"]);
  const brand = labeledWebFact(content, ["brand", "marke"]);
  const quantityText = labeledWebFact(content, ["net quantity", "net weight", "quantity", "nettofüllmenge", "nettofuellmenge", "menge"]);
  const packCountText = labeledWebFact(content, ["pack count", "package count", "stückzahl", "stueckzahl"]);
  const packageQuantity = packageQuantityFromText(quantityText);
  const packCount = packCountFromText(packCountText);
  const ingredients = labeledWebFact(content, ["ingredients", "zutaten"]);
  const allergens = labeledWebFact(content, ["allergens", "allergene"]);
  const nutriments = extractPer100gNutriments(content);
  const facts: ExactWebProductFact[] = [];
  if (productName) facts.push({ fieldName: "product_name", value: productName });
  if (brand) facts.push({ fieldName: "brand", value: brand });
  if (quantityText) facts.push({ fieldName: "quantity_text", value: quantityText });
  if (packageQuantity) facts.push({ fieldName: "package_quantity", value: packageQuantity });
  if (packCount !== undefined) facts.push({ fieldName: "pack_count", value: packCount });
  if (ingredients) facts.push({ fieldName: "ingredients", value: ingredients });
  if (allergens) facts.push({ fieldName: "allergens", value: allergens });
  if (nutriments) facts.push({ fieldName: "nutriments", value: nutriments });
  return facts;
}

function normalizedSearchTokens(value: string): string[] {
  return [...new Set(
    value
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLocaleLowerCase("de-DE")
      .match(/[\p{L}\p{N}]+/gu) ?? [],
  )];
}

const SEARCHABLE_FIELDS = [
  "product_name.en",
  "product_name.de",
  "generic_name.en",
  "generic_name.de",
  "brands",
];

function buildOpenFoodFactsSearchQuery(tokens: string[]): string {
  return tokens.map((token) => {
    const term = token.length >= 4 ? `${token}*` : token;
    return `(${SEARCHABLE_FIELDS.map((field) => `${field}:${term}`).join(" OR ")})`;
  }).join(" AND ");
}

function matchesSearchTokens(product: OpenFoodFactsProduct, tokens: string[]): boolean {
  const candidateTokens = new Set(normalizedSearchTokens([
    product.displayName,
    product.brand ?? "",
    product.quantityText ?? "",
  ].join(" ")));

  return tokens.every((token) => [...candidateTokens].some((candidate) => (
    candidate === token || (token.length >= 4 && candidate.startsWith(token))
  )));
}

// Conflicting evidence blocks selection. Missing evidence leaves the amount unknown.
function parsePackageQuantity(product: Record<string, unknown>): Quantity | ProductIdentityError | undefined {
  const value = numberValue(product.product_quantity);
  const unit = stringValue(product.product_quantity_unit)?.toLowerCase();
  const structured = value && value > 0 && unit && ["piece", "g", "kg", "ml", "l"].includes(unit)
    ? { value, unit: unit as Quantity["unit"] } : undefined;
  const text = stringValue(product.quantity);
  if (!text) return structured;
  const { net: parsed, review } = packageDeclarations(text);
  if (review === "drained_exceeds_net") {
    return new ProductIdentityError("Drained weight exceeds the net package weight. Check the label before selecting manually.");
  }
  // Never substitute a structured amount for ambiguous text (range, serving,
  // drained weight, or nested multiplier).
  if (!parsed) return undefined;
  const { total } = parsed;
  if (!structured) return total;
  const a = normalizeQuantity(structured);
  const b = normalizeQuantity(total);
  if (a.unit === b.unit && a.value.toPrecision(12) === b.value.toPrecision(12)) return structured;
  const each = parsed.each && normalizeQuantity(parsed.each);
  const question = each && each.unit === a.unit && each.value.toPrecision(12) === a.value.toPrecision(12)
    ? "Is the smaller amount for one item? Check the package before selecting manually."
    : "Check the package before selecting manually.";
  return new ProductIdentityError(
    `Package label totals ${total.value} ${total.unit}, but the catalog lists ${structured.value} ${structured.unit}. ${question}`,
  );
}

function mapOpenFoodFactsProduct(product: Record<string, unknown>, requestedBarcode: string): OpenFoodFactsProduct | ProductIdentityError | null {
  const returnedBarcode = stringValue(product.code);
  if (!returnedBarcode || !sameTradeItem(returnedBarcode, requestedBarcode)) return null;
  const displayName = stringValue(product.product_name_de)
    ?? stringValue(product.product_name)
    ?? stringValue(product.product_name_en);
  if (!displayName) return null;

  const packageQuantity = parsePackageQuantity(product);
  if (packageQuantity instanceof ProductIdentityError) return packageQuantity;
  const nutriments = objectValue(product.nutriments);
  const lastModifiedSeconds = numberValue(product.last_modified_t);
  const lastModified = lastModifiedSeconds
    ? new Date(lastModifiedSeconds * 1000).toISOString()
    : stringValue(product.last_modified);
  const novaGroup = numberValue(product.nova_group);
  const german = labelText(product.ingredients_text_de);
  const ingredients = german ?? labelText(product.ingredients_text);
  const language = stringValue(product.lang);

  return {
    barcode: requestedBarcode,
    displayName,
    brand: textValue(product.brands),
    marketTags: stringArray(product.countries_tags),
    quantityText: stringValue(product.quantity),
    packageQuantity,
    ingredients,
    ingredientLanguage: german ? "de" : ingredients && language && /^[a-z]{2}$/.test(language) ? language : undefined,
    allergens: labelText(product.allergens),
    allergenTags: labelTags(product.allergens_tags),
    traces: labelText(product.traces),
    traceTags: labelTags(product.traces_tags),
    labelClaims: labelText(product.labels),
    nutriments: nutriments && { ...nutriments, nutrition_data_per: stringValue(product.nutrition_data_per) },
    imageUrl: stringValue(product.image_front_url) ?? stringValue(product.image_url),
    categories: stringArray(product.categories_tags),
    nutriScore: stringValue(product.nutriscore_grade),
    novaGroup,
    lastModified,
  };
}

const PRODUCT_FIELDS = [
  "code",
  "product_name",
  "product_name_de",
  "product_name_en",
  "brands",
  "countries_tags",
  "quantity",
  "product_quantity",
  "product_quantity_unit",
  "ingredients_text",
  "ingredients_text_de",
  "lang",
  "traces",
  "traces_tags",
  "labels",
  "allergens",
  "allergens_tags",
  "nutriments",
  "nutrition_data_per",
  "image_front_url",
  "image_url",
  "categories_tags",
  "nutriscore_grade",
  "nova_group",
  "last_modified_t",
  "last_modified",
].join(",");

// One retry for transient read failures within the original timeout.
// Leave longer or date-based Retry-After instructions to a later user request.
async function readOpenFoodFacts(fetcher: Fetcher, url: string, options: RequestInit) {
  const response = await fetcher(url, options);
  if (![429, 502, 503, 504].includes(response.status)) return response;
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter !== null && !/^[01]$/.test(retryAfter)) return response;
  await response.body?.cancel();
  const delay = retryAfter === "1" || response.status === 429 ? 1000 : 350;
  await new Promise(resolve => setTimeout(resolve, delay));
  options.signal?.throwIfAborted();
  return fetcher(url, options);
}

export async function lookupOpenFoodFactsProduct(
  rawBarcode: string,
  fetcher: Fetcher = fetch,
): Promise<OpenFoodFactsProduct | null> {
  const barcode = globalGtin(rawBarcode);
  const url = `${OPEN_FOOD_FACTS_BASE}/api/v3/product/${encodeURIComponent(barcode)}.json?fields=${encodeURIComponent(PRODUCT_FIELDS)}`;
  const response = await readOpenFoodFacts(fetcher, url, requestOptions());
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Open Food Facts returned HTTP ${response.status}`);
  const body = await response.json() as OpenFoodFactsResponse;
  const found = body.status === 1 || body.status === "success" || body.result?.id === "product_found";
  if (!found && body.result?.id === "product_not_found") return null;
  const product = found && body.product && mapOpenFoodFactsProduct(body.product, barcode);
  if (product instanceof ProductIdentityError) throw product;
  if (!product || (body.code !== undefined && !sameTradeItem(body.code, barcode))) {
    throw new ProductIdentityError("Open Food Facts returned unverified product data. Check the package or select manually.");
  }
  return product;
}

export async function searchOpenFoodFactsProducts(
  rawQuery: string,
  fetcher: Fetcher = fetch,
): Promise<OpenFoodFactsProduct[]> {
  const query = rawQuery.trim();
  if (/^[\d\s-]+$/.test(query)) throw new Error("Use a product name or brand, or scan the barcode separately.");
  if (query.length < 2 || query.length > 100) throw new Error("Enter at least two characters to search products.");
  const tokens = normalizedSearchTokens(query);
  if (tokens.length === 0) throw new Error("Enter a product name or brand to search.");
  const response = await readOpenFoodFacts(fetcher, `${OPEN_FOOD_FACTS_SEARCH_BASE}/search`, {
    ...requestOptions(),
    method: "POST",
    headers: { ...requestOptions().headers, "content-type": "application/json" },
    body: JSON.stringify({
      q: buildOpenFoodFactsSearchQuery(tokens),
      fields: ["code", "product_name", "product_name.de", "product_name.en", "brands", "quantity", "product_quantity", "product_quantity_unit"],
      page_size: 30,
      langs: ["de", "en"],
      boost_phrase: true,
    }),
  });
  if (!response.ok) throw new Error(`Open Food Facts search returned HTTP ${response.status}`);
  const body = await response.json() as OpenFoodFactsSearchResponse;
  if (!Array.isArray(body.hits)) throw new Error("Invalid Open Food Facts search response");
  const products: OpenFoodFactsProduct[] = [];
  for (const candidate of recordArray(body.hits)) {
    const rawBarcode = stringValue(candidate.code);
    if (!rawBarcode) continue;
    let barcode: string;
    try {
      barcode = globalGtin(rawBarcode);
    } catch {
      continue;
    }
    const mapped = mapOpenFoodFactsProduct(candidate, barcode);
    if (
      mapped && !(mapped instanceof ProductIdentityError)
      && matchesSearchTokens(mapped, tokens)
      && !products.some((product) => product.barcode === mapped.barcode)
    ) {
      products.push(mapped);
    }
  }
  return products;
}

export function usablePrice(item: OpenPriceObservation, barcode: string): boolean {
  return !!item.id.trim() && !!item.productCode && sameTradeItem(item.productCode, barcode)
    && Number.isFinite(item.price) && item.price > 0 && /^[A-Z]{3}$/.test(item.currency)
    && (item.date === undefined || (/^\d{4}-\d{2}-\d{2}$/.test(item.date) && Number.isFinite(Date.parse(item.date))
      && new Date(item.date).toISOString().slice(0, 10) === item.date))
    && (item.receiptQuantity === undefined || (Number.isFinite(item.receiptQuantity) && item.receiptQuantity > 0))
    && (item.pricePer === undefined || /^(UNIT|KILOGRAM|LITER)$/i.test(item.pricePer)
      || packageQuantityFromText(item.pricePer) !== undefined);
}

export async function fetchOpenPrices(
  rawBarcode: string,
  fetcher: Fetcher = fetch,
): Promise<OpenPriceObservation[]> {
  const barcode = globalGtin(rawBarcode);
  const params = new URLSearchParams({ product_code: barcode, type: "PRODUCT", size: "20", order_by: "-date" });
  const response = await fetcher(`${OPEN_PRICES_BASE}/prices?${params}`, requestOptions());
  if (!response.ok) throw new Error(`Open Prices returned HTTP ${response.status}`);
  const body = await response.json() as { items?: Record<string, unknown>[] };
  if (!Array.isArray(body.items)) throw new Error("Invalid Open Prices response");
  return recordArray(body.items).flatMap((item) => {
    const id = item.id;
    if (typeof id === "number" && (!Number.isSafeInteger(id) || id <= 0)) return [];
    const price = numberValue(item.price);
    const currency = stringValue(item.currency);
    const productCode = stringValue(item.product_code);
    if (item.duplicate_of != null || (item.type !== undefined && item.type !== "PRODUCT")) return [];
    if (!productCode || !sameTradeItem(productCode, barcode)) return [];
    if (item.receipt_quantity != null && numberValue(item.receipt_quantity) === undefined) return [];
    if (item.price_per != null && !stringValue(item.price_per)) return [];
    if (item.date != null && !stringValue(item.date)) return [];
    if ((typeof id !== "number" && typeof id !== "string") || price === undefined || !currency) return [];
    const location = objectValue(item.location);
    const proof = objectValue(item.proof);
    const observation = {
      id: String(id),
      productCode: barcode,
      productName: stringValue(item.product_name),
      price,
      currency,
      date: stringValue(item.date),
      pricePer: stringValue(item.price_per),
      receiptQuantity: numberValue(item.receipt_quantity),
      storeName: stringValue(location?.osm_name) ?? stringValue(location?.osm_display_name),
      location: stringValue(location?.osm_name) ? { osm_name: stringValue(location?.osm_name) } : undefined,
      proof: typeof proof?.id === "number" || typeof proof?.id === "string" ? { id: proof.id } : undefined,
    };
    return usablePrice(observation, barcode) ? [observation] : [];
  });
}

export async function searchUsdaFoods(
  rawQuery: string,
  apiKey: string,
  fetcher: Fetcher = fetch,
): Promise<UsdaFoodCandidate[]> {
  const query = rawQuery.trim();
  if (query.length < 2 || query.length > 100) throw new Error("Enter at least two characters to search generic foods.");
  if (!apiKey.trim()) throw new Error("USDA_FDC_API_KEY is not configured.");
  const response = await fetcher(`${USDA_BASE}/foods/search?api_key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "content-type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ query, dataType: ["Foundation", "SR Legacy", "Survey (FNDDS)"], pageSize: 8 }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`USDA FoodData Central returned HTTP ${response.status}`);
  const body = await response.json() as { foods?: Record<string, unknown>[] };
  return (body.foods ?? []).flatMap((food) => {
    const fdcId = numberValue(food.fdcId);
    const description = stringValue(food.description);
    const dataType = stringValue(food.dataType);
    if (!fdcId || !description || !dataType) return [];
    return [{
      fdcId,
      description,
      dataType,
      foodCategory: stringValue(food.foodCategory),
      score: numberValue(food.score),
    }];
  });
}

export async function fetchUsdaFoodDetails(
  fdcId: number,
  apiKey: string,
  fetcher: Fetcher = fetch,
): Promise<Record<string, unknown>> {
  if (!Number.isInteger(fdcId) || fdcId <= 0) throw new Error("A valid USDA FDC food ID is required.");
  if (!apiKey.trim()) throw new Error("USDA_FDC_API_KEY is not configured.");
  const response = await fetcher(`${USDA_BASE}/food/${fdcId}?api_key=${encodeURIComponent(apiKey)}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`USDA FoodData Central returned HTTP ${response.status}`);
  return await response.json() as Record<string, unknown>;
}

export async function fetchExactWebProductSources(
  rawBarcode: string,
  fetcher: Fetcher = fetch,
): Promise<ExactWebProductSource[]> {
  const barcode = globalGtin(rawBarcode);
  const searchResponse = await fetcher(KEENABLE_SEARCH_URL, {
    ...keenableRequestOptions(),
    method: "POST",
    body: JSON.stringify({ query: barcode, max_results: 5, snippet_max_length: 500 }),
  });
  if (!searchResponse.ok) throw new Error(`Keenable search returned HTTP ${searchResponse.status}`);
  const searchBody = objectValue(await searchResponse.json());
  if (!searchBody || !Array.isArray(searchBody.results)) {
    throw new Error("Keenable search returned an invalid response");
  }
  const candidates = recordArray(searchBody.results).flatMap((result) => {
    const url = httpUrl(result.url);
    if (!url) return [];
    return [{
      url,
      title: boundedStringValue(result.title, WEB_SOURCE_METADATA_MAX_CHARS),
      sourceDate: boundedStringValue(result.published_at, WEB_SOURCE_METADATA_MAX_CHARS),
    }];
  }).filter((candidate, index, all) => all.findIndex((other) => other.url === candidate.url) === index)
    .slice(0, WEB_SOURCE_LIMIT);
  if (candidates.length === 0) return [];

  const fetchResponse = await fetcher(KEENABLE_FETCH_URL, {
    ...keenableRequestOptions(),
    method: "POST",
    body: JSON.stringify({
      urls: candidates.map((candidate) => candidate.url),
      content: { max_chars: WEB_CONTENT_MAX_CHARS },
      retrieval: { max_age_hours: 0 },
    }),
  });
  if (!fetchResponse.ok) throw new Error(`Keenable fetch returned HTTP ${fetchResponse.status}`);
  const fetchBody = objectValue(await fetchResponse.json());
  if (!fetchBody || !Array.isArray(fetchBody.results)) {
    throw new Error("Keenable fetch returned an invalid response");
  }
  const sources: ExactWebProductSource[] = [];
  const acceptedUrls = new Set<string>();
  for (const page of recordArray(fetchBody.results)) {
    if (page.error) continue;
    const url = httpUrl(page.url);
    const content = boundedStringValue(page.content, WEB_CONTENT_MAX_CHARS);
    if (!url || !content || !contentContainsExactGtin(content, barcode)) continue;
    const candidate = candidates.find((item) => item.url === url);
    if (!candidate || acceptedUrls.has(url)) continue;
    const facts = extractExactWebFacts(content);
    if (facts.length === 0) continue;
    acceptedUrls.add(url);
    sources.push({
      url,
      title: boundedStringValue(page.title, WEB_SOURCE_METADATA_MAX_CHARS) ?? candidate.title,
      sourceDate: candidate.sourceDate,
      facts,
    });
  }
  return sources;
}
