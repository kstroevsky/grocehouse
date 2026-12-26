import type { CreateManualProductRequest, ManualProductFieldRequest } from "@groceries/contracts";
import { requestJson } from "./request";
import type { ExternalProductCandidate, MatchingMetrics, ProductConversionEdge, ProductConversionSettings, ProductDetail, ProductOption, UsdaFoodCandidate } from "./types";

export type { ManualProductFieldRequest } from "@groceries/contracts";

export async function createManualProduct(displayName: CreateManualProductRequest["displayName"]): Promise<ProductOption> {
  const result = await requestJson<{ product: ProductOption }>("/products/manual", {
    method: "POST",
    body: JSON.stringify({ displayName }),
  });
  return result.product;
}

export async function fetchProductDetail(productId: string): Promise<ProductDetail> {
  const result = await requestJson<{ detail: ProductDetail }>(`/products/${encodeURIComponent(productId)}`);
  return result.detail;
}

export async function saveManualProductField(
  productId: string,
  field: ManualProductFieldRequest,
): Promise<ProductDetail> {
  const result = await requestJson<{ detail: ProductDetail }>(
    `/products/${encodeURIComponent(productId)}/manual-field`,
    { method: "PUT", body: JSON.stringify(field) },
  );
  return result.detail;
}

export async function fetchProductConversionSettings(productId: string): Promise<ProductConversionSettings> {
  const result = await requestJson<{ settings: ProductConversionSettings }>(
    `/products/${encodeURIComponent(productId)}/conversions`,
  );
  return result.settings;
}

export async function saveProductConversionEdge(
  productId: string,
  edge: ProductConversionEdge,
): Promise<ProductConversionSettings> {
  const result = await requestJson<{ settings: ProductConversionSettings }>(
    `/products/${encodeURIComponent(productId)}/conversions`,
    { method: "PUT", body: JSON.stringify(edge) },
  );
  return result.settings;
}

export async function deleteProductConversionEdge(
  productId: string,
  edgeId: string,
): Promise<ProductConversionSettings> {
  const result = await requestJson<{ settings: ProductConversionSettings }>(
    `/products/${encodeURIComponent(productId)}/conversions/${encodeURIComponent(edgeId)}`,
    { method: "DELETE" },
  );
  return result.settings;
}

export async function saveProductUnitPreferences(
  productId: string,
  preferences: ProductConversionSettings["preferences"],
): Promise<ProductConversionSettings> {
  const result = await requestJson<{ settings: ProductConversionSettings }>(
    `/products/${encodeURIComponent(productId)}/unit-preferences`,
    { method: "PUT", body: JSON.stringify(preferences) },
  );
  return result.settings;
}

export async function refreshOpenPrices(productId: string): Promise<ProductDetail> {
  const result = await requestJson<{ detail: ProductDetail }>(
    `/products/${encodeURIComponent(productId)}/open-prices/refresh`,
    { method: "POST" },
  );
  return result.detail;
}

export async function refreshWebProductFacts(productId: string): Promise<{
  detail: ProductDetail;
  matchedSources: number;
  references?: { url: string; sourceDate?: string }[];
  fieldsPersisted: number;
}> {
  return requestJson(
    `/products/${encodeURIComponent(productId)}/web-facts/refresh`,
    { method: "POST" },
  );
}

export async function searchUsdaFoods(productId: string, query: string): Promise<UsdaFoodCandidate[]> {
  const result = await requestJson<{ candidates: UsdaFoodCandidate[] }>(
    `/products/${encodeURIComponent(productId)}/usda/search`,
    { method: "POST", body: JSON.stringify({ query }) },
  );
  return result.candidates;
}

export async function mapUsdaFood(productId: string, fdcId: number): Promise<ProductDetail> {
  const result = await requestJson<{ detail: ProductDetail }>(
    `/products/${encodeURIComponent(productId)}/usda/map`,
    { method: "POST", body: JSON.stringify({ fdcId }) },
  );
  return result.detail;
}

export async function fetchMatchingMetrics(): Promise<MatchingMetrics> {
  return requestJson("/matching-metrics");
}

export async function fetchProducts(): Promise<ProductOption[]> {
  return (await requestJson<{ products: ProductOption[] }>("/products")).products;
}

export async function importOpenFoodFactsProduct(barcode: string, barcodeType?: "upc_e"): Promise<{
  barcode: string;
  product: ProductOption | null;
  cacheHit: boolean;
}> {
  return requestJson("/products/open-food-facts/import", {
    method: "POST",
    body: JSON.stringify({ barcode, ...(barcodeType ? { barcodeType } : {}) }),
  });
}

export async function searchOpenFoodFactsProducts(query: string): Promise<{
  products: ExternalProductCandidate[];
  cacheHit: boolean;
}> {
  return requestJson("/products/open-food-facts/search", {
    method: "POST",
    body: JSON.stringify({ query }),
  });
}
