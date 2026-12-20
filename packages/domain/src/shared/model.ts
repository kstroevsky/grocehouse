export type Currency = "EUR";

export type Unit = "piece" | "g" | "kg" | "ml" | "l";
export type QuantityDimension = "count" | "mass" | "volume";

export type ConversionStatus = "exact" | "estimated" | "incomplete";

export interface ConversionProvenance {
  kind: string;
  reference?: string;
  note?: string;
}

export interface QuantityConversionEdge {
  id: string;
  fromUnit: Unit;
  toUnit: Unit;
  factor?: number;
  status: ConversionStatus;
  provenance: ConversionProvenance;
}

export interface QuantityConversionStep {
  edgeId: string;
  fromUnit: Unit;
  toUnit: Unit;
  factor: number;
  status: Exclude<ConversionStatus, "incomplete">;
  provenance: ConversionProvenance;
}

export interface QuantityConversionResult {
  status: ConversionStatus;
  input: Quantity;
  output?: Quantity;
  path: QuantityConversionStep[];
}

export interface Quantity {
  value: number;
  unit: Unit;
}

export interface NormalizedQuantity {
  value: number;
  unit: "piece" | "g" | "ml";
  dimension: QuantityDimension;
}

export interface Money {
  minor: number;
  currency: Currency;
}

export type PriceBasis =
  | { kind: "line"; paid: Money }
  | { kind: "package"; paid: Money; packages: number }
  | { kind: "piece"; paid: Money; pieces: number }
  | { kind: "mass"; paid: Money; quantity: Quantity }
  | { kind: "volume"; paid: Money; quantity: Quantity };

export type ReceiptLineRole =
  | "stock"
  | "discount"
  | "deposit"
  | "bag"
  | "tax"
  | "tender"
  | "total"
  | "other";

export interface SourceRegion {
  page: number;
  /** Normalized [0, 1] coordinates in the displayed page, with a top-left origin. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ReceiptLineCandidate {
  id: string;
  sequence: number;
  rawText: string;
  role: ReceiptLineRole;
  paidAmount: Money;
  acquisitionQuantity?: Quantity;
  packageQuantity?: Quantity;
  explicitCount?: number;
  priceBasis?: PriceBasis;
  productId?: string;
  /** Read-only review hint. Never a selected identity. */
  suggestedProductId?: string;
  productResolution?: ProductResolutionMethod;
  sourceRegion?: SourceRegion & { price?: SourceRegion };
  confidence?: number;
  confirmationState?: "pending" | "confirmed";
}

export type ReceiptIntegrityState = "pass" | "fail" | "insufficient_evidence";

export type ReceiptIntegrityRule =
  | "required_presence"
  | "receipt_total"
  | "item_sum"
  | "quantity_unit_price";

export interface ReceiptIntegrityCheck {
  rule: ReceiptIntegrityRule;
  state: ReceiptIntegrityState;
  message: string;
  evidence?: Record<string, unknown>;
}

export type ProductResolutionMethod =
  | "retailer_alias"
  | "receipt_history"
  | "barcode"
  | "external_search"
  | "manual"
  | "new_product"
  | "generic"
  | "recovery_photo";

export interface ReceiptDraft {
  id: string;
  storeName: string;
  purchasedAt: string;
  currency: Currency;
  printedTotal: Money | null;
  parser: { provider: string; version: string };
  lines: ReceiptLineCandidate[];
  integrityChecks?: ReceiptIntegrityCheck[];
  reviewRevision?: number;
  productMatchRevision?: number;
  productMatchesReviewedRevision?: number;
  duplicateReview?: {
    state: "clear" | "needs_review" | "same_purchase" | "distinct_purchase";
    matchedDraftId?: string;
    reason?: "source_hash" | "content_fingerprint" | "retailer_time_total" | "fiscal_identity";
  };
}

export interface ProductIdentity {
  id: string;
  kind: "packaged" | "generic";
  displayName: string;
  barcode?: string;
}

export interface PurchaseLine {
  id: string;
  purchaseId: string;
  sourceLineId: string;
  sequence: number;
  rawText: string;
  role: ReceiptLineRole;
  paidAmount: Money;
  productId?: string;
  acquisitionQuantity?: Quantity;
  packageQuantity?: Quantity;
  priceBasis?: PriceBasis;
}

export interface Purchase {
  id: string;
  operationId: string;
  receiptDraftId: string;
  storeName: string;
  purchasedAt: string;
  printedTotal: Money | null;
  lines: PurchaseLine[];
}

export interface PriceObservation {
  id: string;
  purchaseLineId: string;
  productId: string;
  storeName: string;
  observedAt: string;
  paid: Money;
  basis: PriceBasis;
}

export interface StockLot {
  id: string;
  productId: string;
  purchaseLineId?: string;
  acquired: NormalizedQuantity;
  remaining: NormalizedQuantity;
}

export type StockMovementKind =
  | "purchase"
  | "consume"
  | "discard"
  | "transfer"
  | "correction"
  | "prepared_input"
  | "prepared_output"
  | "reversal";

export interface StockMovement {
  id: string;
  kind: StockMovementKind;
  operationId: string;
  lotId: string;
  purchaseLineId?: string;
  quantity: NormalizedQuantity;
  occurredAt: string;
  reversesMovementId?: string;
}

export type StocktakeItemState = "unseen" | "counted" | "skipped";

export interface StocktakeItem {
  id: string;
  lotId: string;
  productId: string;
  displayName: string;
  expectedRemaining: number;
  unit: "piece" | "g" | "ml";
  location?: string;
  state: StocktakeItemState;
  countedRemaining?: number;
}

export type StocktakeObservationViewType = "overview" | "perspective" | "package" | "barcode" | "label";

export interface StocktakeObservation {
  id: string;
  viewType: StocktakeObservationViewType;
  contentType: "image/png" | "image/jpeg";
  sizeBytes: number;
  capturedAt?: string;
  createdAt: string;
}

export interface StocktakeFoundItem {
  id: string;
  clientItemId: string;
  sourceProposalId: string;
  overlapGroupId?: string;
  displayName: string;
  productId?: string;
  countedQuantity: number;
  unit: "piece" | "g" | "ml";
  location?: string;
  evidenceObservationIds: string[];
}

export interface StocktakeSession {
  id: string;
  locationScope?: string;
  state: "open" | "applied" | "cancelled";
  createdAt: string;
  appliedAt?: string;
  items: StocktakeItem[];
  foundItems?: StocktakeFoundItem[];
  observations?: StocktakeObservation[];
}

export interface ConfirmationResult {
  purchase: Purchase;
  lots: StockLot[];
  movements: StockMovement[];
  prices: PriceObservation[];
}

export interface InMemoryLedger {
  confirmationsByOperationId: Map<string, ConfirmationResult>;
}
