import type { PriceBasis, ReceiptDraft, StocktakeSession, Unit } from "@groceries/domain";
import type { ProductNutrition, StockActionEvidence } from "@groceries/contracts";

export interface PantryItem {
  lotId: string;
  productId: string;
  displayName: string;
  remaining: number;
  acquired: number;
  unit: "piece" | "g" | "ml";
  location?: string | null;
  purchaseLineId?: string;
  storeName?: string;
  purchasedAt?: string;
  paidMinor?: number;
  openedAt?: string;
  pendingLabel?: { date: string; labelType: "use_by" | "best_before" };
  printedExpiry?: {
    labelType?: "use_by" | "best_before";
    revision?: number;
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

export interface MinimumStockRule {
  productId: string;
  productName: string;
  minimum: { value: number; unit: Unit };
  target: { value: number; unit: Unit } | null;
  createdByMemberId: string;
  updatedByMemberId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ShoppingIntent {
  id: string;
  productId: string;
  productName: string;
  sourceMovementId: string | null;
  origin: Record<string, unknown> & { kind: "explicit_user" | "recipe" | "minimum_stock" | "depletion_event" };
  quantity: { value: number; unit: Unit } | null;
  unit: Unit | null;
  quantityStatus: "exact" | "estimated" | "incomplete";
  state: "active" | "resolved";
  resolution: "completed" | "no_longer_needed" | "dismissed" | null;
  createdByMemberId: string;
  resolvedByMemberId: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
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

export interface MinimumStockRefreshResult {
  intents: ShoppingIntent[];
  resolvedIntentIds: string[];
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
  isReversed?: boolean;
  linkedPreparationId?: string;
  reason?: StockActionEvidence["reason"] | "prepared_dish_meal";
  approximate?: boolean;
  fromLocation?: string | null;
  toLocation?: string | null;
}

export interface HouseholdStatisticsQuantity {
  unit: "piece" | "g" | "ml";
  quantity: number;
  movementCount: number;
}

export interface HouseholdStatisticsMealQuantity {
  unit: "piece" | "g" | "ml";
  quantity: number;
  mealCount: number;
}

export interface HouseholdStatisticsMealCost {
  currency: "EUR";
  mealCount: number;
  completeMealCount: number;
  status: "exact" | "incomplete";
  knownMinor: number;
  totalMinor: number | null;
}

export interface HouseholdStatisticsNutrient {
  key: string;
  unit: "kcal" | "g";
  value: number | null;
  knownValue: number;
  status: "exact" | "estimated" | "incomplete";
}

export interface HouseholdStatisticsNutrition {
  mealCount: number;
  completeMealCount: number;
  estimatedMealCount: number;
  status: "exact" | "estimated" | "incomplete";
  nutrients: HouseholdStatisticsNutrient[];
}

export interface HouseholdStatisticsAvailableNutrition {
  lotCount: number;
  completeLotCount: number;
  estimatedLotCount: number;
  status: "exact" | "estimated" | "incomplete";
  nutrients: HouseholdStatisticsNutrient[];
}

export interface HouseholdStatistics {
  spending: {
    currency: "EUR";
    purchaseCount: number;
    confirmedLineCount: number;
    receiptTotalMinor: number;
    confirmedLineTotalMinor: number;
    receiptLineDifferenceMinor: number;
    /** Six most recent UTC calendar months, oldest first, including months with no receipts. */
    monthly?: Array<{
      month: string; // YYYY-MM, UTC purchase date
      purchaseCount: number;
      confirmedLineCount: number;
      receiptTotalMinor: number;
      confirmedLineTotalMinor: number;
      receiptLineDifferenceMinor: number;
    }>;
    /** Receipt-spending groups in the same six-month UTC window, five store labels plus an optional remainder. */
    stores?: Array<{
      storeName: string | null;
      isOther: boolean;
      purchaseCount: number;
      confirmedLineCount: number;
      receiptTotalMinor: number;
      confirmedLineTotalMinor: number;
      receiptLineDifferenceMinor: number;
    }>;
    /** Confirmed-line spending by saved product identity for the same six UTC months. */
    products?: Array<{
      productId: string | null;
      displayName: string | null;
      isOther: boolean;
      purchaseCount: number;
      lineCount: number;
      paidTotalMinor: number;
    }>;
  };
  foodUse: HouseholdStatisticsQuantity[];
  waste: HouseholdStatisticsQuantity[];
  wasteByReason?: Array<HouseholdStatisticsQuantity & {
    reason: "spoilage" | "waste" | "other" | "unspecified";
  }>;
  availableNutrition?: HouseholdStatisticsAvailableNutrition;
  meals: {
    household: HouseholdStatisticsMealQuantity[];
    members: Array<{
      memberId: string;
      quantities: HouseholdStatisticsMealQuantity[];
    }>;
  };
  mealCost?: {
    household: HouseholdStatisticsMealCost;
    members: Array<HouseholdStatisticsMealCost & { memberId: string }>;
  };
  nutrition?: {
    household: HouseholdStatisticsNutrition;
    members: Array<HouseholdStatisticsNutrition & { memberId: string }>;
  };
}

export interface PurchaseItem {
  id: string;
  receiptDraftId: string;
  storeName: string;
  purchasedAt: string;
  printedTotalMinor: number;
  lineCount: number;
}

export interface PurchaseLineDetail {
  id: string;
  sourceCandidateId: string;
  sequence: number;
  rawText: string;
  role: string;
  paidMinor: number;
  currency: "EUR";
  productId?: string;
  productName?: string;
  acquisitionQuantity?: number;
  acquisitionUnit?: string;
  packageQuantity?: number;
  packageUnit?: string;
  priceBasis?: PriceBasis;
}

export interface PurchaseDetail {
  receiptEvidence?: {
    method: "manual" | "manual-recovery" | "android" | "image";
    parserProvider: string | null;
    parserVersion: string | null;
    original?: { sha256: string; sizeBytes: number; contentType: "image/heic" };
    upload?: { sha256: string; contentType: "image/png" | "image/jpeg"; sizeBytes: number };
  };
  purchase: PurchaseItem & { currency: "EUR" };
  lines: PurchaseLineDetail[];
}

export interface PriceHistoryItem {
  id: string;
  purchaseLineId: string;
  /** Added to price history responses; absent from older cached snapshots. */
  purchaseId?: string;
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
  detection?: {
    state: "unavailable" | "not_started" | "in_progress" | "completed" | "failed";
    error?: string;
    retryAvailable?: boolean;
  };
  candidates: RecoveryCandidate[];
}

export interface ProductField {
  decision?: "accepted" | "override" | "unknown" | "conflict" | "superseded";
  language?: string;
  sourceDate?: string;
  stale?: boolean;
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
  manualRevisions?: Record<"ingredients" | "allergens" | "nutriments", string>;
  nutrition?: ProductNutrition;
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

export interface MatchingMetricsCohort {
  sessions: number;
  eligibleStockLines: number;
  repeatAliasEligible: number;
  repeatAliasHits: number;
  repeatAliasHitRate: number | null;
  automaticPreselections: number;
  wrongPreselections: number;
  falsePreselectionRate: number | null;
  corrections: number;
  lineAmountEdits?: number;
  printedTotalEdits?: number;
  confirmationActions?: number;
  partialConfirmationActions?: number;
  finalConfirmationActions?: number;
  recoveryPhotos?: number;
  barcodeScans: number;
  externalSearches: number;
  trackedInterventions?: number;
  medianTrackedInterventionsPerReceipt?: number | null;
  reviewControlPresses?: number;
  medianReviewControlPressesPerReceipt?: number | null;
  reviewTextEntryCharacters?: number;
  manualQueryCharacters: number;
  completedReviews: number;
  averageReviewDurationMs: number | null;
  averageIntakeToReviewReadyMs?: number | null;
  averageIntakeToConfirmationMs?: number | null;
}

export interface MatchingMetrics extends MatchingMetricsCohort {
  retryActions?: number;
  queuedReceiptRetryActions?: number;
  recoveryPhotoDetectionRetryActions?: number;
  retailerCohorts?: {
    first: MatchingMetricsCohort;
    repeat: MatchingMetricsCohort;
  };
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
