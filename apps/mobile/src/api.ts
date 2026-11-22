import type { PriceBasis, ReceiptDraft, StocktakeItem, StocktakeSession } from "@groceries/domain";
import { accessHeaders } from "./accessContext";

const API_BASE = process.env.EXPO_PUBLIC_API_BASE_URL?.trim() || "http://127.0.0.1:4310";

export interface PantryItem {
  lotId: string;
  productId: string;
  displayName: string;
  remaining: number;
  acquired: number;
  unit: "piece" | "g" | "ml";
  purchaseLineId?: string;
  storeName?: string;
  purchasedAt?: string;
  paidMinor?: number;
  openedAt?: string;
  printedExpiry?: {
    date: string;
    source: string;
    observedAt: string;
  };
  openedShelfLife?: {
    days: number;
    provider: string;
    fetchedAt: string;
  };
  effectiveExpiry?: {
    date: string;
    basis: Array<"printed_expiry" | "opened_shelf_life">;
  };
  freshnessAssessment?: {
    assessment: "fresh" | "use_soon" | "spoiled";
    note?: string;
    assessedAt: string;
  };
}

export interface HouseholdPantrySync {
  kind: "groceries.household.pantry-sync";
  formatVersion: 1;
  revision: string;
  changed: boolean;
  pantry?: PantryItem[];
}

export interface HouseholdSnapshot {
  pantry: PantryItem[];
  stocktake: StocktakeSession | null;
  movements: MovementItem[];
  purchases: PurchaseItem[];
  prices: PriceHistoryItem[];
  products: ProductOption[];
  matchingMetrics: MatchingMetrics;
}

export interface HouseholdSnapshotSync {
  kind: "groceries.household.read-snapshot";
  formatVersion: 1;
  revision: string;
  changed: boolean;
  snapshot?: HouseholdSnapshot;
}

export interface MovementItem {
  id: string;
  kind: string;
  operationId: string;
  lotId: string;
  productId: string;
  displayName: string;
  quantity: number;
  unit: "piece" | "g" | "ml";
  occurredAt: string;
  reversesMovementId?: string;
}

export interface PurchaseItem {
  id: string;
  receiptDraftId: string;
  storeName: string;
  purchasedAt: string;
  printedTotalMinor: number;
  lineCount: number;
}

export interface PriceHistoryItem {
  id: string;
  purchaseLineId: string;
  productId: string;
  displayName: string;
  rawText: string;
  storeName: string;
  observedAt: string;
  paidMinor: number;
  currency: "EUR";
  basis: PriceBasis;
}

export interface ProductOption {
  id: string;
  kind: "packaged" | "generic";
  displayName: string;
  barcode?: string;
}

export interface RecoveryAssignment {
  id: string;
  clientAssignmentId: string;
  lineId: string;
  productId: string;
  state: "accepted" | "rejected" | "superseded";
  confirmedByMemberId: string;
  confirmedAt: string;
  supersededAt?: string;
}

export interface RecoveryCandidate {
  id: string;
  clientCandidateId: string;
  provider: string;
  providerVersion?: string;
  label?: string;
  brand?: string;
  barcode?: string;
  packQuantity?: { value: number; unit: "piece" | "g" | "kg" | "ml" | "l" };
  productId?: string;
  sourceRegion?: { page: number; x: number; y: number; width: number; height: number };
  confidence?: number;
  state: "proposed" | "assigned" | "rejected";
  createdAt: string;
  suggestedLineId?: string;
  suggestedLineScore?: number;
  suggestedLineReasons?: Array<"barcode" | "label" | "brand" | "package_quantity">;
  assignments: RecoveryAssignment[];
}

export interface RecoveryPhoto {
  id: string;
  clientPhotoId: string;
  originalName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  createdByMemberId: string;
  createdAt: string;
  candidates: RecoveryCandidate[];
}

export interface ProductField {
  fieldName: string;
  value: unknown;
  provider: string;
  providerRecordId?: string | null;
  fetchedAt: string;
  confidence?: number;
  userOverride: boolean;
}

export interface PublicPriceObservation {
  id: string;
  price: number;
  currency: string;
  date?: string | null;
  pricePer?: string | null;
  receiptQuantity?: number;
  storeName?: string | null;
  provider: string;
  providerRecordId: string;
}

export interface ProductDetail {
  product: {
    id: string;
    kind: "packaged" | "generic";
    displayName: string;
    barcode?: string | null;
  };
  fields: ProductField[];
  publicPrices: PublicPriceObservation[];
}

export interface ProductConversionEdge {
  id: string;
  fromUnit: "piece" | "g" | "kg" | "ml" | "l";
  toUnit: "piece" | "g" | "kg" | "ml" | "l";
  factor?: number;
  status: "exact" | "estimated" | "incomplete";
  provenance: {
    kind: string;
    reference?: string;
    note?: string;
  };
}

export interface ProductConversionSettings {
  edges: ProductConversionEdge[];
  preferences: {
    preferredUseUnit: "piece" | "g" | "kg" | "ml" | "l" | null;
    preferredShoppingUnit: "piece" | "g" | "kg" | "ml" | "l" | null;
  };
}

export interface ExternalProductCandidate {
  barcode: string;
  displayName: string;
  brand?: string;
  quantityText?: string;
  ingredients?: string;
  allergens?: string;
  imageUrl?: string;
  categories?: string[];
  nutriScore?: string;
  novaGroup?: number;
  lastModified?: string;
}

export interface UsdaFoodCandidate {
  fdcId: number;
  description: string;
  dataType: string;
  foodCategory?: string;
  score?: number;
}

export interface MatchingMetrics {
  sessions: number;
  eligibleStockLines: number;
  repeatAliasEligible: number;
  repeatAliasHits: number;
  repeatAliasHitRate: number | null;
  automaticPreselections: number;
  wrongPreselections: number;
  falsePreselectionRate: number | null;
  corrections: number;
  barcodeScans: number;
  externalSearches: number;
  manualQueryCharacters: number;
  completedReviews: number;
  averageReviewDurationMs: number | null;
}

export type ReviewDraft = ReceiptDraft & {
  status: string;
  reviewRevision: number;
  productMatchRevision: number;
};

export interface ConfirmDraftResult {
  confirmation: {
    purchaseId: string;
    receiptDraftId: string;
    lotCount: number;
    movementCount: number;
    priceCount: number;
    confirmedLineIds?: string[];
    remainingLineCount?: number;
    fullyConfirmed?: boolean;
  };
  pantry: PantryItem[];
}

export class ApiRequestError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "ApiRequestError";
  }
}

function parseResponseBody(text: string, response: Response): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (response.ok) throw error;
    return {};
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(accessHeaders())) headers.set(name, value);
  if (init?.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
  });
  const text = await response.text();
  const body = parseResponseBody(text, response);
  if (!response.ok) {
    const message = typeof body === "object" && body !== null && "message" in body
      ? String((body as { message: unknown }).message)
      : `${response.status} ${response.statusText}`;
    throw new ApiRequestError(message, response.status);
  }
  return body as T;
}

async function responseJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  const body = parseResponseBody(text, response);
  if (!response.ok) {
    const message = typeof body === "object" && body !== null && "message" in body
      ? String((body as { message: unknown }).message)
      : `${response.status} ${response.statusText}`;
    throw new ApiRequestError(message, response.status);
  }
  return body as T;
}

export async function createImageDraft(args: {
  intakeId: string;
  uri: string;
  originalName: string;
}): Promise<ReviewDraft> {
  const form = new FormData();
  const lowerName = args.originalName.toLowerCase();
  const type = lowerName.endsWith(".png") ? "image/png" : "image/jpeg";
  form.append("file", { uri: args.uri, name: args.originalName, type } as unknown as Blob);
  const response = await fetch(`${API_BASE}/receipt-drafts/from-image?intakeId=${encodeURIComponent(args.intakeId)}`, {
    method: "POST",
    headers: accessHeaders(),
    body: form,
  });
  return (await responseJson<{ draft: ReviewDraft }>(response)).draft;
}

export async function uploadRecoveryPhoto(args: {
  draftId: string;
  photoId: string;
  uri: string;
  originalName: string;
}): Promise<RecoveryPhoto> {
  const form = new FormData();
  const lowerName = args.originalName.toLowerCase();
  const type = lowerName.endsWith(".png") ? "image/png" : "image/jpeg";
  form.append("file", { uri: args.uri, name: args.originalName, type } as unknown as Blob);
  const response = await fetch(
    `${API_BASE}/receipt-drafts/${encodeURIComponent(args.draftId)}/recovery-photos?photoId=${encodeURIComponent(args.photoId)}`,
    { method: "POST", headers: accessHeaders(), body: form },
  );
  const result = await responseJson<{ recoveryPhoto?: RecoveryPhoto }>(response);
  if (!result.recoveryPhoto) throw new Error("Recovery photo upload completed without retained evidence");
  return result.recoveryPhoto;
}

export async function fetchRecoveryPhotos(draftId: string): Promise<RecoveryPhoto[]> {
  const result = await requestJson<{ recoveryPhotos: RecoveryPhoto[] }>(
    `/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos`,
  );
  return result.recoveryPhotos;
}

export function recoveryPhotoMediaSource(draftId: string, photoId: string): {
  uri: string;
  headers: Record<string, string>;
} {
  return {
    uri: `${API_BASE}/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos/${encodeURIComponent(photoId)}/media`,
    headers: accessHeaders(),
  };
}

export async function assignRecoveryCandidate(args: {
  draftId: string;
  photoId: string;
  candidateId: string;
  assignmentId: string;
  lineId: string;
  productId: string;
  operationId?: string;
  reviewRevision?: number;
  productMatchRevision?: number;
  eventAt?: string;
}): Promise<{ draft: ReviewDraft; recoveryPhotos: RecoveryPhoto[] }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(args.draftId)}/recovery-photos/${encodeURIComponent(args.photoId)}/candidates/${encodeURIComponent(args.candidateId)}/assignment`,
    {
      method: "PATCH",
      body: JSON.stringify({
        action: "assign",
        assignmentId: args.assignmentId,
        lineId: args.lineId,
        productId: args.productId,
        operationId: args.operationId,
        reviewRevision: args.reviewRevision,
        productMatchRevision: args.productMatchRevision,
        eventAt: args.eventAt,
      }),
    },
  );
}

export async function rejectRecoveryCandidate(args: {
  draftId: string;
  photoId: string;
  candidateId: string;
  operationId?: string;
  reviewRevision?: number;
  productMatchRevision?: number;
  eventAt?: string;
}): Promise<{ draft: ReviewDraft; recoveryPhotos: RecoveryPhoto[] }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(args.draftId)}/recovery-photos/${encodeURIComponent(args.photoId)}/candidates/${encodeURIComponent(args.candidateId)}/assignment`,
    {
      method: "PATCH",
      body: JSON.stringify({
        action: "reject",
        operationId: args.operationId,
        reviewRevision: args.reviewRevision,
        productMatchRevision: args.productMatchRevision,
        eventAt: args.eventAt,
      }),
    },
  );
}

export async function createFixtureDraft(args: {
  intakeId: string;
  fixtureId: "edeka" | "kaufland";
  originalName: string;
}): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>("/receipt-drafts/from-fixture", {
    method: "POST",
    body: JSON.stringify(args),
  });
  return result.draft;
}

export async function fetchDraft(draftId: string): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(`/receipt-drafts/${encodeURIComponent(draftId)}`);
  return result.draft;
}

export async function resolveDuplicateReview(
  draft: Pick<ReviewDraft, "id" | "reviewRevision">,
  action: "same_purchase" | "distinct_purchase",
  operationId?: string,
  eventAt?: string,
): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draft.id)}/duplicate-review`,
    {
      method: "PATCH",
      body: JSON.stringify({
        action,
        ...(operationId ? { operationId, reviewRevision: draft.reviewRevision, ...(eventAt ? { eventAt } : {}) } : {}),
      }),
    },
  );
  return result.draft;
}

export async function updateDraftLineAmount(
  draft: Pick<ReviewDraft, "id" | "reviewRevision">,
  lineId: string,
  paidMinor: number,
  operationId?: string,
  eventAt?: string,
): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(lineId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        paidMinor,
        ...(operationId ? { operationId, reviewRevision: draft.reviewRevision, ...(eventAt ? { eventAt } : {}) } : {}),
      }),
    },
  );
  return result.draft;
}

export async function resolveDraftLineProduct(
  draft: Pick<ReviewDraft, "id" | "reviewRevision" | "productMatchRevision">,
  lineId: string,
  choice: { action: "create" | "create_generic" } | { action: "match"; productId: string } | { action: "reject" },
  operationId?: string,
  eventAt?: string,
): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(lineId)}/product`,
    {
      method: "PATCH",
      body: JSON.stringify({
        ...choice,
        ...(operationId ? {
          operationId,
          reviewRevision: draft.reviewRevision,
          productMatchRevision: draft.productMatchRevision,
          ...(eventAt ? { eventAt } : {}),
        } : {}),
      }),
    },
  );
  return result.draft;
}

export async function lookupDraftLineBarcode(
  draftId: string,
  lineId: string,
  barcode: string,
  barcodeType?: "upc_e",
  guard?: { operationId: string; eventAt: string; reviewRevision: number; productMatchRevision: number },
): Promise<{ draft: ReviewDraft; product?: ProductDetail; cacheHit: boolean }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(lineId)}/products/barcode`,
    {
      method: "POST",
      body: JSON.stringify({ barcode, ...(barcodeType ? { barcodeType } : {}), ...(guard ?? {}) }),
    },
  );
}

export async function searchDraftLineProducts(
  draftId: string,
  lineId: string,
  query: string,
): Promise<{ products: ExternalProductCandidate[]; cacheHit: boolean }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(lineId)}/products/search`,
    { method: "POST", body: JSON.stringify({ query }) },
  );
}

export async function chooseDraftLineSearchProduct(
  draftId: string,
  lineId: string,
  barcode: string,
  guard?: { operationId: string; eventAt: string; reviewRevision: number; productMatchRevision: number },
): Promise<{ draft: ReviewDraft; product?: ProductDetail; cacheHit: boolean }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(lineId)}/products/search/choose`,
    { method: "POST", body: JSON.stringify({ barcode, ...(guard ?? {}) }) },
  );
}

export async function fetchProductDetail(productId: string): Promise<ProductDetail> {
  const result = await requestJson<{ detail: ProductDetail }>(`/products/${encodeURIComponent(productId)}`);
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

export async function fetchPantry(): Promise<PantryItem[]> {
  return (await requestJson<{ pantry: PantryItem[] }>("/pantry")).pantry;
}

export async function fetchHouseholdPantrySync(revision?: string): Promise<HouseholdPantrySync> {
  const query = revision ? `?revision=${encodeURIComponent(revision)}` : "";
  return (await requestJson<{ sync: HouseholdPantrySync }>(`/household/sync${query}`)).sync;
}

export async function fetchHouseholdSnapshot(revision?: string): Promise<HouseholdSnapshotSync> {
  const query = revision ? `?revision=${encodeURIComponent(revision)}` : "";
  return (await requestJson<{ sync: HouseholdSnapshotSync }>(`/household/snapshot${query}`)).sync;
}

export async function fetchOpenStocktake(): Promise<StocktakeSession | null> {
  return (await requestJson<{ stocktake: StocktakeSession | null }>("/stocktakes/open")).stocktake;
}

export async function createStocktake(args: {
  sessionId: string;
  locationScope?: string;
}): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>("/stocktakes", {
    method: "POST",
    body: JSON.stringify({
      sessionId: args.sessionId,
      ...(args.locationScope ? { locationScope: args.locationScope } : {}),
    }),
  });
  return result.stocktake;
}

export async function updateStocktakeItem(args: {
  sessionId: string;
  itemId: string;
  action: "count" | "skip";
  countedRemaining?: number;
  expectedState: StocktakeItem["state"];
  expectedCountedRemaining?: number;
  operationId: string;
  eventAt?: string;
}): Promise<StocktakeSession> {
  const body = args.action === "count"
    ? { action: "count" as const, countedRemaining: args.countedRemaining }
    : { action: "skip" as const };
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(args.sessionId)}/items/${encodeURIComponent(args.itemId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        ...body,
        expectedState: args.expectedState,
        ...(args.expectedState === "counted" ? { expectedCountedRemaining: args.expectedCountedRemaining } : {}),
        operationId: args.operationId,
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return result.stocktake;
}

export async function cancelStocktake(sessionId: string): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(sessionId)}/cancel`,
    { method: "POST" },
  );
  return result.stocktake;
}

export async function applyStocktake(args: {
  sessionId: string;
  operationId: string;
  eventAt?: string;
}): Promise<{
  stocktake: StocktakeSession;
  pantry: PantryItem[];
  result: {
    sessionId: string;
    corrections: Array<{
      movementId: string;
      lotId: string;
      previousRemaining: number;
      remaining: number;
      unit: StocktakeItem["unit"];
    }>;
  };
}> {
  return requestJson(`/stocktakes/${encodeURIComponent(args.sessionId)}/apply`, {
    method: "POST",
    body: JSON.stringify({
      operationId: args.operationId,
      ...(args.eventAt ? { eventAt: args.eventAt } : {}),
    }),
  });
}

export async function fetchMovements(): Promise<MovementItem[]> {
  return (await requestJson<{ movements: MovementItem[] }>("/history/movements")).movements;
}

export async function fetchPurchases(): Promise<PurchaseItem[]> {
  return (await requestJson<{ purchases: PurchaseItem[] }>("/history/purchases")).purchases;
}

export async function fetchPrices(): Promise<PriceHistoryItem[]> {
  return (await requestJson<{ prices: PriceHistoryItem[] }>("/history/prices")).prices;
}

export async function fetchProducts(): Promise<ProductOption[]> {
  return (await requestJson<{ products: ProductOption[] }>("/products")).products;
}

export async function confirmDraft(
  draft: Pick<ReviewDraft, "id" | "reviewRevision" | "productMatchRevision">,
  operationId: string,
  lineIds?: string[],
  eventAt?: string,
): Promise<ConfirmDraftResult> {
  return requestJson<ConfirmDraftResult>(`/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`, {
    method: "POST",
    body: JSON.stringify({
      operationId,
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
      ...(lineIds ? { lineIds } : {}),
      ...(eventAt ? { eventAt } : {}),
    }),
  });
}

export async function stockAction(args: {
  lotId: string;
  operationId: string;
  kind: "consume" | "discard";
  expectedRemaining?: number;
  quantity: number;
  unit: "piece" | "g" | "ml";
  eventAt?: string;
}): Promise<{ movementId: string; pantry: PantryItem[] }> {
  const result = await requestJson<{ result: { movementId: string }; pantry: PantryItem[] }>(
    `/lots/${encodeURIComponent(args.lotId)}/action`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: args.operationId,
        kind: args.kind,
        ...(args.expectedRemaining !== undefined ? { expectedRemaining: args.expectedRemaining } : {}),
        quantity: args.quantity,
        unit: args.unit,
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return { movementId: result.result.movementId, pantry: result.pantry };
}

export async function openLot(args: {
  lotId: string;
  operationId: string;
  eventAt?: string;
}): Promise<PantryItem[]> {
  const result = await requestJson<{ pantry: PantryItem[] }>(`/lots/${encodeURIComponent(args.lotId)}/open`, {
    method: "POST",
    body: JSON.stringify({
      operationId: args.operationId,
      ...(args.eventAt ? { eventAt: args.eventAt } : {}),
    }),
  });
  return result.pantry;
}

export async function recordPrintedExpiry(args: {
  lotId: string;
  operationId: string;
  date: string;
  source: string;
  eventAt?: string;
}): Promise<PantryItem[]> {
  const result = await requestJson<{ pantry: PantryItem[] }>(
    `/lots/${encodeURIComponent(args.lotId)}/printed-expiry`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: args.operationId,
        date: args.date,
        source: args.source,
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return result.pantry;
}

export async function recordFreshnessAssessment(args: {
  lotId: string;
  operationId: string;
  assessment: "fresh" | "use_soon" | "spoiled";
  note?: string;
  eventAt?: string;
}): Promise<PantryItem[]> {
  const result = await requestJson<{ pantry: PantryItem[] }>(
    `/lots/${encodeURIComponent(args.lotId)}/freshness-assessment`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: args.operationId,
        assessment: args.assessment,
        ...(args.note ? { note: args.note } : {}),
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return result.pantry;
}

export async function correctStock(args: {
  lotId: string;
  operationId: string;
  expectedRemaining: number;
  correctedRemaining: number;
  unit: "piece" | "g" | "ml";
  eventAt?: string;
}): Promise<{ movementId: string; pantry: PantryItem[] }> {
  const result = await requestJson<{ result: { movementId: string }; pantry: PantryItem[] }>(
    `/lots/${encodeURIComponent(args.lotId)}/correct`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: args.operationId,
        expectedRemaining: args.expectedRemaining,
        correctedRemaining: args.correctedRemaining,
        unit: args.unit,
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return { movementId: result.result.movementId, pantry: result.pantry };
}

export async function undoMovement(movementId: string, operationId: string, eventAt?: string): Promise<PantryItem[]> {
  const result = await requestJson<{ pantry: PantryItem[] }>(`/movements/${encodeURIComponent(movementId)}/undo`, {
    method: "POST",
    body: JSON.stringify({ operationId, ...(eventAt ? { eventAt } : {}) }),
  });
  return result.pantry;
}
