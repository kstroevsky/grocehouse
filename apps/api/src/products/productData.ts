import type { Quantity } from "@groceries/domain";

type Fetcher = (input: string | URL, init?: RequestInit) => Promise<Response>;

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
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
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

function contentContainsExactGtin(content: string, expectedBarcode: string): boolean {
  for (const candidate of content.match(/\d(?:[\s-]?\d){7,17}/g) ?? []) {
    try {
      if (normalizeGtin(candidate) === expectedBarcode) return true;
    } catch {
      // Ignore numeric text that is not a valid GTIN.
    }
  }
  return false;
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

export async function fetchExactWebProductSources(
  rawBarcode: string,
  fetcher: Fetcher = fetch,
): Promise<ExactWebProductSource[]> {
  const barcode = normalizeGtin(rawBarcode);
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
