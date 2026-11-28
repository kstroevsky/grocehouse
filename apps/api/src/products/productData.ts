import type { Quantity } from "@groceries/domain";

type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>;

const OPEN_FOOD_FACTS_BASE = "https://world.openfoodfacts.org";
const OPEN_FOOD_FACTS_SEARCH_BASE = "https://search.openfoodfacts.org";
const OPEN_PRICES_BASE = "https://prices.openfoodfacts.org/api/v1";
const USDA_BASE = "https://api.nal.usda.gov/fdc/v1";
const REQUEST_TIMEOUT_MS = 8_000;

interface OpenFoodFactsResponse {
  code?: string;
  status?: number | string;
  result?: { id?: string };
  product?: Record<string, unknown>;
}

interface OpenFoodFactsSearchResponse {
  hits?: Record<string, unknown>[];
}

export interface OpenFoodFactsProduct {
  barcode: string;
  displayName: string;
  brand?: string;
  marketTags?: string[];
  quantityText?: string;
  packageQuantity?: Quantity;
  ingredients?: string;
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

export type BarcodeType = "upc_e";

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

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === "string");
  return strings.length > 0 ? strings : undefined;
}

function textValue(value: unknown): string | undefined {
  return stringValue(value) ?? stringArray(value)?.join(", ");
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

function isValidGtinCheckDigit(value: string): boolean {
  const digits = [...value].map(Number);
  const checkDigit = digits.pop();
  if (checkDigit === undefined) return false;
  const weightedSum = digits.reverse().reduce(
    (sum, digit, index) => sum + digit * (index % 2 === 0 ? 3 : 1),
    0,
  );
  return (10 - weightedSum % 10) % 10 === checkDigit;
}

export function normalizeGtin(rawValue: string, barcodeType?: BarcodeType): string {
  const value = rawValue.trim().replace(/[\s-]/g, "");
  if (barcodeType === "upc_e") {
    if (!/^\d{8}$/.test(value)) throw new Error("Use a valid 8-digit UPC-E barcode.");
    const numberSystem = value[0];
    if (numberSystem !== "0" && numberSystem !== "1") {
      throw new Error("UPC-E supports number system 0 or 1.");
    }

    const compressed = value.slice(1, 7);
    const first = compressed[0]!;
    const second = compressed[1]!;
    const third = compressed[2]!;
    const fourth = compressed[3]!;
    const fifth = compressed[4]!;
    const sixth = compressed[5]!;
    const upcABody = sixth <= "2"
      ? `${numberSystem}${first}${second}${sixth}0000${third}${fourth}${fifth}`
      : sixth === "3"
        ? `${numberSystem}${first}${second}${third}00000${fourth}${fifth}`
        : sixth === "4"
          ? `${numberSystem}${first}${second}${third}${fourth}00000${fifth}`
          : `${numberSystem}${first}${second}${third}${fourth}${fifth}0000${sixth}`;
    const expanded = `${upcABody}${value[7]}`;
    if (!isValidGtinCheckDigit(expanded)) throw new Error("The barcode check digit is invalid.");
    return expanded;
  }

  if (!/^\d+$/.test(value) || ![8, 12, 13, 14].includes(value.length)) {
    throw new Error("Use a valid EAN-8, UPC-A, EAN-13, or ITF-14 barcode.");
  }
  if (!isValidGtinCheckDigit(value)) throw new Error("The barcode check digit is invalid.");
  return value;
}

function parsePackageQuantity(product: Record<string, unknown>): Quantity | undefined {
  const value = numberValue(product.product_quantity);
  const unit = stringValue(product.product_quantity_unit)?.toLowerCase();
  if (value && value > 0 && unit && ["piece", "g", "kg", "ml", "l"].includes(unit)) {
    return { value, unit: unit as Quantity["unit"] };
  }

  const quantityText = stringValue(product.quantity);
  if (!quantityText) return undefined;
  const multipack = quantityText.match(/(\d+)\s*[x×]\s*(\d+(?:[,.]\d+)?)\s*(kg|g|ml|l)\b/i);
  const single = quantityText.match(/(\d+(?:[,.]\d+)?)\s*(kg|g|ml|l)\b/i);
  const match = multipack ?? single;
  if (!match) return undefined;
  const amountText = multipack ? multipack[2] : single?.[1];
  const unitText = multipack ? multipack[3] : single?.[2];
  if (!amountText || !unitText) return undefined;
  const count = multipack?.[1] ? Number(multipack[1]) : 1;
  const amount = Number(amountText.replace(",", ".")) * count;
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  return { value: amount, unit: unitText.toLowerCase() as Quantity["unit"] };
}

function mapOpenFoodFactsProduct(product: Record<string, unknown>, requestedBarcode: string): OpenFoodFactsProduct | null {
  const returnedBarcode = stringValue(product.code);
  if (!returnedBarcode || returnedBarcode !== requestedBarcode) return null;
  const displayName = stringValue(product.product_name_de)
    ?? stringValue(product.product_name)
    ?? stringValue(product.product_name_en);
  if (!displayName) return null;

  const nutriments = objectValue(product.nutriments);
  const lastModifiedSeconds = numberValue(product.last_modified_t);
  const lastModified = lastModifiedSeconds
    ? new Date(lastModifiedSeconds * 1000).toISOString()
    : stringValue(product.last_modified);
  const novaGroup = numberValue(product.nova_group);

  return {
    barcode: requestedBarcode,
    displayName,
    brand: textValue(product.brands),
    marketTags: stringArray(product.countries_tags),
    quantityText: stringValue(product.quantity),
    packageQuantity: parsePackageQuantity(product),
    ingredients: stringValue(product.ingredients_text_de) ?? stringValue(product.ingredients_text),
    allergens: stringValue(product.allergens),
    allergenTags: stringArray(product.allergens_tags),
    nutriments,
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
  "allergens",
  "allergens_tags",
  "nutriments",
  "image_front_url",
  "image_url",
  "categories_tags",
  "nutriscore_grade",
  "nova_group",
  "last_modified_t",
  "last_modified",
].join(",");

export async function lookupOpenFoodFactsProduct(
  rawBarcode: string,
  fetcher: Fetcher = fetch,
): Promise<OpenFoodFactsProduct | null> {
  const barcode = normalizeGtin(rawBarcode);
  const url = `${OPEN_FOOD_FACTS_BASE}/api/v3/product/${encodeURIComponent(barcode)}.json?fields=${encodeURIComponent(PRODUCT_FIELDS)}`;
  const response = await fetcher(url, requestOptions());
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Open Food Facts returned HTTP ${response.status}`);
  const body = await response.json() as OpenFoodFactsResponse;
  const found = body.status === 1 || body.status === "success" || body.result?.id === "product_found";
  if (!found || !body.product) return null;
  return mapOpenFoodFactsProduct(body.product, barcode);
}

export async function searchOpenFoodFactsProducts(
  rawQuery: string,
  fetcher: Fetcher = fetch,
): Promise<OpenFoodFactsProduct[]> {
  const query = rawQuery.trim();
  if (query.length < 2 || query.length > 100) throw new Error("Enter at least two characters to search products.");
  const tokens = normalizedSearchTokens(query);
  if (tokens.length === 0) throw new Error("Enter a product name or brand to search.");
  const response = await fetcher(`${OPEN_FOOD_FACTS_SEARCH_BASE}/search`, {
    ...requestOptions(),
    method: "POST",
    headers: { ...requestOptions().headers, "content-type": "application/json" },
    body: JSON.stringify({
      q: buildOpenFoodFactsSearchQuery(tokens),
      fields: ["code", "product_name", "product_name.de", "product_name.en", "brands", "quantity"],
      page_size: 30,
      langs: ["de", "en"],
      boost_phrase: true,
    }),
  });
  if (!response.ok) throw new Error(`Open Food Facts search returned HTTP ${response.status}`);
  const body = await response.json() as OpenFoodFactsSearchResponse;
  const products: OpenFoodFactsProduct[] = [];
  for (const candidate of body.hits ?? []) {
    const rawBarcode = stringValue(candidate.code);
    if (!rawBarcode) continue;
    let barcode: string;
    try {
      barcode = normalizeGtin(rawBarcode);
    } catch {
      continue;
    }
    const mapped = mapOpenFoodFactsProduct(candidate, barcode);
    if (
      mapped
      && matchesSearchTokens(mapped, tokens)
      && !products.some((product) => product.barcode === mapped.barcode)
    ) {
      products.push(mapped);
    }
  }
  return products;
}

export async function fetchOpenPrices(
  rawBarcode: string,
  fetcher: Fetcher = fetch,
): Promise<OpenPriceObservation[]> {
  const barcode = normalizeGtin(rawBarcode);
  const params = new URLSearchParams({ product_code: barcode, type: "PRODUCT", size: "20", order_by: "-date" });
  const response = await fetcher(`${OPEN_PRICES_BASE}/prices?${params}`, requestOptions());
  if (!response.ok) throw new Error(`Open Prices returned HTTP ${response.status}`);
  const body = await response.json() as { items?: Record<string, unknown>[] };
  return (body.items ?? []).flatMap((item) => {
    const id = item.id;
    const price = numberValue(item.price);
    const currency = stringValue(item.currency);
    const productCode = stringValue(item.product_code);
    if (productCode && productCode !== barcode) return [];
    if ((typeof id !== "number" && typeof id !== "string") || price === undefined || !currency) return [];
    const location = objectValue(item.location);
    const proof = objectValue(item.proof);
    return [{
      id: String(id),
      productCode,
      productName: stringValue(item.product_name),
      price,
      currency,
      date: stringValue(item.date),
      pricePer: stringValue(item.price_per),
      receiptQuantity: numberValue(item.receipt_quantity),
      storeName: stringValue(location?.osm_name) ?? stringValue(location?.osm_display_name),
      location,
      proof,
    }];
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
