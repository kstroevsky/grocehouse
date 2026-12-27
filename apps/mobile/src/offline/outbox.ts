import {
  createManualReceiptDraftRequestSchema,
  parsePreparationCommand,
  parseShoppingCommand,
  type ReviewedReceiptRole,
  type ShoppingCommand,
  type PreparationCommand,
  receiptReviewControlPressActionSchema,
  receiptLineQuantityCommandSchema,
  receiptPurchaseDateCommandSchema,
  stockActionRequestSchema,
  relocateLotRequestSchema,
  type StockActionEvidence,
  type CreateManualReceiptDraftRequest,
  type ReceiptReviewControlPressAction,
  receiptPriceCheckCommandSchema,
  type ReceiptPriceCheckCommand,
  type ReceiptLineQuantityCommand,
  type ReceiptPurchaseDateCommand,
  type AndroidReceiptObservationSubmission,
  nativeReceiptCommandSchema,
  printedLabelCommandSchema,
  type PrintedLabelCommand,
} from "@groceries/contracts";
import { manualReceiptOperationId, manualReceiptRecoveryOperationId, isManualReceiptSource } from "../localDb/receiptSessionSource";
import type { StocktakeSession } from "@groceries/domain";

export type OutboxState = "pending" | "sending" | "failed";

export interface OutboxRecord {
  operation_id: string;
  kind: string;
  payload_json: string;
  payload_hash: string;
  event_at: string;
  state: OutboxState;
  attempts: number;
  last_error: string | null;
}

export function replayablePendingPrefix<T extends OutboxRecord>(rows: T[]): T[] {
  const replayable: T[] = [];
  for (const row of rows) {
    if (row.state !== "pending") break;
    replayable.push(row);
  }
  return replayable;
}

export interface ConfirmPurchasePayload {
  sessionId: string;
  draftId: string;
  reviewRevision: number;
  productMatchRevision: number;
  lineIds: string[];
}

export interface ReceiptDraftCreatePayload {
  sessionId: string;
  uri: string;
  originalName: string;
  nativeSubmission?: AndroidReceiptObservationSubmission;
}

export type ManualReceiptEvidence = Omit<CreateManualReceiptDraftRequest, "operationId">;

export interface ManualReceiptDraftCreatePayload {
  sessionId: string;
  evidence: ManualReceiptEvidence;
}

export function manualReceiptDraftPayload(payload: unknown, operationId: string): ManualReceiptDraftCreatePayload {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new InvalidOutboxOperationError(`Outbox operation ${operationId} has invalid manual purchase data`);
  }
  const record = payload as Record<string, unknown>;
  const sessionId = requiredString(record, "sessionId", operationId);
  const parsed = createManualReceiptDraftRequestSchema.omit({ operationId: true }).safeParse(record.evidence);
  if (operationId !== manualReceiptOperationId(sessionId) || operationId.length > 200 || !parsed.success || Object.keys(record).some((key) => key !== "sessionId" && key !== "evidence")) {
    throw new InvalidOutboxOperationError(`Outbox operation ${operationId} has invalid manual purchase data`);
  }
  return { sessionId, evidence: parsed.data };
}

export interface ManualReceiptRecoveryPayload extends ReceiptDraftCreatePayload {
  evidence: ManualReceiptEvidence;
}

export function manualReceiptRecoveryPayload(payload: unknown, operationId: string): ManualReceiptRecoveryPayload {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new InvalidOutboxOperationError(`Outbox operation ${operationId} has invalid manual recovery data`);
  }
  const record = payload as Record<string, unknown>;
  const sessionId = requiredString(record, "sessionId", operationId);
  const uri = requiredString(record, "uri", operationId);
  const originalName = requiredString(record, "originalName", operationId);
  const parsed = createManualReceiptDraftRequestSchema.omit({ operationId: true }).safeParse(record.evidence);
  if (operationId !== manualReceiptRecoveryOperationId(sessionId) || operationId.length > 200
    || isManualReceiptSource(uri) || !parsed.success
    || Object.keys(record).some(key => !["sessionId", "uri", "originalName", "evidence"].includes(key))) {
    throw new InvalidOutboxOperationError(`Outbox operation ${operationId} has invalid manual recovery data`);
  }
  return { sessionId, uri, originalName, evidence: parsed.data };
}

export interface StockActionPayload extends StockActionEvidence {
  lotId: string;
  kind: "consume" | "discard";
  expectedRemaining?: number;
  quantity: number;
  unit: "piece" | "g" | "ml";
}

export interface StockCorrectionPayload {
  lotId: string;
  expectedRemaining: number;
  correctedRemaining: number;
  unit: "piece" | "g" | "ml";
}

export interface RelocateLotPayload {
  lotId: string;
  expectedRemaining: number;
  expectedLocation: string | null;
  location: string | null;
}

export interface UndoMovementPayload {
  movementId: string;
}

export interface OpenLotPayload {
  lotId: string;
}

export interface PrintedExpiryPayload {
  lotId: string;
  date: string;
  source: string;
}

export interface FreshnessAssessmentPayload {
  lotId: string;
  assessment: "fresh" | "use_soon" | "spoiled";
  note?: string;
}

export interface StocktakeApplyPayload {
  sessionId: string;
}

export interface StocktakeCreatePayload {
  sessionId: string;
  locationScope?: string;
}

export interface StocktakeCancelPayload {
  sessionId: string;
}

export interface StocktakeItemUpdatePayload {
  sessionId: string;
  itemId: string;
  action: "count" | "skip";
  countedRemaining?: number;
  expectedState: "unseen" | "counted" | "skipped";
  expectedCountedRemaining?: number;
}

export interface ReceiptDuplicateReviewPayload {
  draftId: string;
  action: "same_purchase" | "distinct_purchase";
  reviewRevision: number;
}

export interface ReceiptLineAmountPayload {
  reviewedRole?: ReviewedReceiptRole;
  draftId: string;
  lineId: string;
  paidMinor: number;
  textEntryCharacters?: number;
  reviewRevision: number;
}

export interface ReceiptPrintedTotalPayload {
  draftId: string;
  printedTotalMinor: number;
  textEntryCharacters?: number;
  reviewRevision: number;
}

export type ReceiptPurchaseDatePayload = ReceiptPurchaseDateCommand;

export interface ReceiptProductResolutionPayload {
  draftId: string;
  lineId: string;
  action: "create" | "create_generic" | "match" | "reject";
  productId?: string;
  reviewRevision: number;
  productMatchRevision: number;
}

export interface ReceiptBarcodeLookupPayload {
  draftId: string;
  lineId: string;
  barcode: string;
  barcodeType?: "upc_e";
  reviewRevision: number;
  productMatchRevision: number;
}

export interface ReceiptExternalProductChoosePayload {
  draftId: string;
  lineId: string;
  barcode: string;
  reviewRevision: number;
  productMatchRevision: number;
}

export interface ReceiptRecoveryPhotoUploadPayload {
  draftId: string;
  photoId: string;
  uri: string;
  originalName: string;
}

export interface ReceiptRecoveryAssignmentPayload {
  draftId: string;
  photoId: string;
  candidateId: string;
  assignmentId: string;
  lineId: string;
  productId: string;
  reviewRevision: number;
  productMatchRevision: number;
}

export interface ReceiptRecoveryRejectionPayload {
  draftId: string;
  photoId: string;
  candidateId: string;
  reviewRevision: number;
  productMatchRevision: number;
}

export type ReceiptRetryActionPayload =
  | { action: "queued_changes" }
  | { action: "recovery_photo_detection"; draftId: string; photoId: string };

export interface ReceiptReviewControlPressPayload {
  draftId: string;
  action: ReceiptReviewControlPressAction;
}

const RECEIPT_WORK_OUTBOX_KINDS = new Set([
  "receipt_draft_create",
  "receipt_native_create",
  "receipt_manual_draft_create",
  "receipt_manual_intake_recover",
  "confirm_purchase",
  "receipt_duplicate_review",
  "receipt_price_check",
  "receipt_line_amount",
  "receipt_line_quantity",
  "receipt_printed_total",
  "receipt_purchase_date",
  "receipt_product_resolution",
  "receipt_barcode_lookup",
  "receipt_external_product_choose",
  "receipt_recovery_photo_upload",
  "receipt_recovery_assignment",
  "receipt_recovery_rejection",
  "receipt_review_control_press",
]);

export function isReceiptWorkOutboxKind(kind: string): boolean {
  return RECEIPT_WORK_OUTBOX_KINDS.has(kind);
}

export type ReplayDispatchResult =
  | { kind: "shopping_command"; result: unknown; payload: ShoppingCommand }
  | { kind: "preparation_command"; result: unknown; payload: PreparationCommand }
  | { kind: "confirm_purchase"; result: unknown; payload: ConfirmPurchasePayload }
  | { kind: "receipt_draft_create"; result: unknown; payload: ReceiptDraftCreatePayload }
  | { kind: "receipt_manual_draft_create"; result: unknown; payload: ManualReceiptDraftCreatePayload }
  | { kind: "receipt_manual_intake_recover"; result: unknown; payload: ManualReceiptRecoveryPayload }
  | { kind: "receipt_duplicate_review"; result: unknown; payload: ReceiptDuplicateReviewPayload }
  | { kind: "receipt_price_check"; result: unknown; payload: ReceiptPriceCheckCommand }
  | { kind: "receipt_line_amount"; result: unknown; payload: ReceiptLineAmountPayload }
  | { kind: "receipt_line_quantity"; result: unknown; payload: ReceiptLineQuantityCommand }
  | { kind: "receipt_printed_total"; result: unknown; payload: ReceiptPrintedTotalPayload }
  | { kind: "receipt_purchase_date"; result: unknown; payload: ReceiptPurchaseDatePayload }
  | { kind: "receipt_product_resolution"; result: unknown; payload: ReceiptProductResolutionPayload }
  | { kind: "receipt_barcode_lookup"; result: unknown; payload: ReceiptBarcodeLookupPayload }
  | { kind: "receipt_external_product_choose"; result: unknown; payload: ReceiptExternalProductChoosePayload }
  | { kind: "receipt_recovery_photo_upload"; result: unknown; payload: ReceiptRecoveryPhotoUploadPayload }
  | { kind: "receipt_recovery_assignment"; result: unknown; payload: ReceiptRecoveryAssignmentPayload }
  | { kind: "receipt_recovery_rejection"; result: unknown; payload: ReceiptRecoveryRejectionPayload }
  | { kind: "receipt_retry_action"; result: unknown; payload: ReceiptRetryActionPayload }
  | { kind: "receipt_review_control_press"; result: unknown; payload: ReceiptReviewControlPressPayload }
  | { kind: "stocktake_create"; result: unknown; payload: StocktakeCreatePayload }
  | { kind: "stocktake_apply"; result: unknown; payload: StocktakeApplyPayload }
  | { kind: "stocktake_cancel"; result: unknown; payload: StocktakeCancelPayload }
  | { kind: "stocktake_item_update"; result: unknown; payload: StocktakeItemUpdatePayload }
  | { kind: "stock_action"; result: unknown; payload: StockActionPayload }
  | { kind: "stock_correction"; result: unknown; payload: StockCorrectionPayload }
  | { kind: "lot_relocation"; result: unknown; payload: RelocateLotPayload }
  | { kind: "undo_movement"; result: unknown; payload: UndoMovementPayload }
  | { kind: "open_lot"; result: unknown; payload: OpenLotPayload }
  | { kind: "printed_label"; result: unknown; payload: PrintedLabelCommand }
  | { kind: "printed_expiry"; result: unknown; payload: PrintedExpiryPayload }
  | { kind: "freshness_assessment"; result: unknown; payload: FreshnessAssessmentPayload };

export interface ReplayTransport {
  shoppingCommand(command: ShoppingCommand): Promise<unknown>;
  preparationCommand(command: PreparationCommand): Promise<unknown>;
  confirmPurchase(args: ConfirmPurchasePayload & { operationId: string; eventAt: string }): Promise<unknown>;
  createReceiptDraft(
    args: ReceiptDraftCreatePayload & { operationId: string; eventAt: string; attempts: number },
  ): Promise<unknown>;
  createManualReceiptDraft(args: CreateManualReceiptDraftRequest): Promise<unknown>;
  recoverFailedReceiptIntake(intakeId: string, args: CreateManualReceiptDraftRequest): Promise<unknown>;
  resolveDuplicateReview(args: ReceiptDuplicateReviewPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  verifyReceiptPrices(args: ReceiptPriceCheckCommand & { operationId: string; eventAt: string }): Promise<unknown>;
  updateDraftLineAmount(args: ReceiptLineAmountPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  updateDraftLineQuantity(args: ReceiptLineQuantityCommand & { operationId: string; eventAt: string }): Promise<unknown>;
  updateDraftPrintedTotal(args: ReceiptPrintedTotalPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  updateDraftPurchaseDate(args: ReceiptPurchaseDatePayload & { operationId: string; eventAt: string }): Promise<unknown>;
  resolveDraftLineProduct(args: ReceiptProductResolutionPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  lookupDraftLineBarcode(args: ReceiptBarcodeLookupPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  chooseDraftLineSearchProduct(args: ReceiptExternalProductChoosePayload & { operationId: string; eventAt: string }): Promise<unknown>;
  uploadRecoveryPhoto(args: ReceiptRecoveryPhotoUploadPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  assignRecoveryCandidate(args: ReceiptRecoveryAssignmentPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  rejectRecoveryCandidate(args: ReceiptRecoveryRejectionPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  recordReceiptRetryAction(args: ReceiptRetryActionPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  recordReceiptReviewControlPress(args: ReceiptReviewControlPressPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  createStocktake(args: StocktakeCreatePayload & { operationId: string; eventAt: string }): Promise<unknown>;
  applyStocktake(args: StocktakeApplyPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  cancelStocktake(args: StocktakeCancelPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  updateStocktakeItem(args: StocktakeItemUpdatePayload & { operationId: string; eventAt: string }): Promise<unknown>;
  stockAction(args: StockActionPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  correctStock(args: StockCorrectionPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  relocateLot?(args: RelocateLotPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  undoMovement(args: UndoMovementPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  openLot(args: OpenLotPayload & { operationId: string; eventAt: string }): Promise<unknown>;
  recordPrintedExpiry(args: (PrintedExpiryPayload | PrintedLabelCommand) & { operationId: string; eventAt: string }): Promise<unknown>;
  recordFreshnessAssessment(
    args: FreshnessAssessmentPayload & { operationId: string; eventAt: string },
  ): Promise<unknown>;
}

export class InvalidOutboxOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidOutboxOperationError";
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => [key, canonicalize(record[key])]),
    );
  }
  return value;
}

export function canonicalPayloadJson(payload: unknown): string {
  const json = JSON.stringify(canonicalize(payload));
  if (json === undefined) throw new Error("Outbox payload must be JSON serializable");
  return json;
}

export function payloadDigest(payloadJson: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < payloadJson.length; index += 1) {
    hash ^= payloadJson.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function serializeOutboxPayload(payload: unknown): { payloadJson: string; payloadHash: string } {
  const payloadJson = canonicalPayloadJson(payload);
  return { payloadJson, payloadHash: payloadDigest(payloadJson) };
}

export function assertOperationPayloadCompatible(
  existing: Pick<OutboxRecord, "operation_id" | "kind" | "payload_json">,
  kind: string,
  payloadJson: string,
): void {
  if (existing.kind !== kind || existing.payload_json !== payloadJson) {
    throw new Error(`Operation ${existing.operation_id} is already queued with a different payload`);
  }
}

export function recoveredOutboxState(state: OutboxState): Exclude<OutboxState, "sending"> {
  return state === "sending" ? "pending" : state;
}

function parsePayload(row: Pick<OutboxRecord, "operation_id" | "payload_json">): unknown {
  try {
    return JSON.parse(row.payload_json) as unknown;
  } catch {
    throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid JSON payload`);
  }
}

function recordPayload(row: Pick<OutboxRecord, "operation_id" | "payload_json">): Record<string, unknown> {
  const payload = parsePayload(row);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid payload shape`);
  }
  return payload as Record<string, unknown>;
}

function requiredString(payload: Record<string, unknown>, key: string, operationId: string): string {
  const value = payload[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new InvalidOutboxOperationError(`Outbox operation ${operationId} is missing ${key}`);
  }
  return value;
}

function requiredNumber(payload: Record<string, unknown>, key: string, operationId: string): number {
  const value = payload[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new InvalidOutboxOperationError(`Outbox operation ${operationId} is missing ${key}`);
  }
  return value;
}

function optionalTextEntryCharacters(payload: Record<string, unknown>, operationId: string): number | undefined {
  const value = payload.textEntryCharacters;
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || typeof value !== "number" || value < 0 || value > 64) {
    throw new InvalidOutboxOperationError(`Outbox operation ${operationId} has invalid textEntryCharacters`);
  }
  return value;
}

export function recoveryPhotoUploadPayload(
  row: Pick<OutboxRecord, "operation_id" | "kind" | "payload_json" | "payload_hash">,
): ReceiptRecoveryPhotoUploadPayload {
  if (row.kind !== "receipt_recovery_photo_upload") {
    throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} is not a recovery photo upload`);
  }
  if (row.payload_hash !== payloadDigest(row.payload_json)) {
    throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} payload digest does not match`);
  }
  const payload = recordPayload(row);
  return {
    draftId: requiredString(payload, "draftId", row.operation_id),
    photoId: requiredString(payload, "photoId", row.operation_id),
    uri: requiredString(payload, "uri", row.operation_id),
    originalName: requiredString(payload, "originalName", row.operation_id),
  };
}

export function projectPendingStocktakeMutations(
  stocktake: StocktakeSession | null,
  rows: OutboxRecord[],
): StocktakeSession | null {
  if (!stocktake) return null;
  let projected = stocktake;
  for (const row of rows) {
    if (row.state === "failed") continue;
    if (row.kind !== "stocktake_item_update" && row.kind !== "stocktake_cancel") continue;
    try {
      const payload = recordPayload(row);
      if (requiredString(payload, "sessionId", row.operation_id) !== projected.id) continue;
      if (row.kind === "stocktake_cancel") return null;
      const itemId = requiredString(payload, "itemId", row.operation_id);
      const action = requiredString(payload, "action", row.operation_id);
      if (action !== "count" && action !== "skip") continue;
      const itemIndex = projected.items.findIndex((item) => item.id === itemId);
      if (itemIndex < 0) continue;
      const currentItem = projected.items[itemIndex]!;
      const nextItem = action === "count"
        ? { ...currentItem, state: "counted" as const, countedRemaining: requiredNumber(payload, "countedRemaining", row.operation_id) }
        : { ...currentItem, state: "skipped" as const, countedRemaining: undefined };
      projected = {
        ...projected,
        items: projected.items.map((item, index) => index === itemIndex ? nextItem : item),
      };
    } catch {
      // Invalid rows remain visible to replay/recovery without breaking cached stocktake hydration.
    }
  }
  return projected;
}

function calendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export async function dispatchOutboxOperation(
  row: OutboxRecord,
  transport: ReplayTransport,
): Promise<ReplayDispatchResult> {
  if (row.payload_hash !== payloadDigest(row.payload_json)) {
    throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} payload digest does not match`);
  }
  const payload = recordPayload(row);
  if (row.kind === "shopping_command") {
    const command = parseShoppingCommand(payload, row.operation_id, row.event_at);
    if (!command) throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid shopping command data`);
    return { kind: "shopping_command", payload: command, result: await transport.shoppingCommand(command) };
  }
  if (row.kind === "preparation_command") {
    const command = parsePreparationCommand(payload, row.operation_id, row.event_at);
    if (!command) throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid preparation command data`);
    return { kind: "preparation_command", payload: command, result: await transport.preparationCommand(command) };
  }
  if (row.kind === "receipt_manual_draft_create") {
    const command = manualReceiptDraftPayload(payload, row.operation_id);
    const request = createManualReceiptDraftRequestSchema.safeParse({ ...command.evidence, operationId: row.operation_id });
    if (!request.success) throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid manual purchase identity`);
    const result = await transport.createManualReceiptDraft(request.data);
    return { kind: "receipt_manual_draft_create", result, payload: command };
  }
  if (row.kind === "receipt_manual_intake_recover") {
    const command = manualReceiptRecoveryPayload(payload, row.operation_id);
    const result = await transport.recoverFailedReceiptIntake(command.sessionId, { ...command.evidence, operationId: row.operation_id });
    return { kind: "receipt_manual_intake_recover", result, payload: command };
  }
  if (row.kind === "receipt_draft_create" || row.kind === "receipt_native_create") {
    const command: ReceiptDraftCreatePayload = {
      sessionId: requiredString(payload, "sessionId", row.operation_id),
      uri: requiredString(payload, "uri", row.operation_id),
      originalName: requiredString(payload, "originalName", row.operation_id),
    };
    if ((row.kind === "receipt_native_create") !== Object.prototype.hasOwnProperty.call(payload, "nativeSubmission")) {
      throw new InvalidOutboxOperationError("Receipt operation type does not match native OCR evidence");
    }
    if (row.kind === "receipt_native_create") {
      const parsed = nativeReceiptCommandSchema.safeParse(payload);
      if (!parsed.success || row.operation_id !== `receipt-draft:${command.sessionId}`) {
        throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid native OCR evidence`);
      }
      command.nativeSubmission = parsed.data.nativeSubmission;
    }
    if (Object.keys(payload).some((key) => !["sessionId", "uri", "originalName", "nativeSubmission"].includes(key))) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has unexpected receipt fields`);
    }
    const result = await transport.createReceiptDraft({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
      attempts: row.attempts,
    });
    return { kind: "receipt_draft_create", result, payload: command };
  }

  if (row.kind === "confirm_purchase") {
    const lineIds = payload.lineIds;
    if (!Array.isArray(lineIds) || lineIds.some((lineId) => typeof lineId !== "string" || lineId.length === 0)) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid lineIds`);
    }
    const command: ConfirmPurchasePayload = {
      sessionId: requiredString(payload, "sessionId", row.operation_id),
      draftId: requiredString(payload, "draftId", row.operation_id),
      reviewRevision: requiredNumber(payload, "reviewRevision", row.operation_id),
      productMatchRevision: requiredNumber(payload, "productMatchRevision", row.operation_id),
      lineIds,
    };
    const result = await transport.confirmPurchase({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "confirm_purchase", result, payload: command };
  }

  if (row.kind === "receipt_duplicate_review") {
    const action = requiredString(payload, "action", row.operation_id);
    if (action !== "same_purchase" && action !== "distinct_purchase") {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid duplicate review action`);
    }
    const command: ReceiptDuplicateReviewPayload = {
      draftId: requiredString(payload, "draftId", row.operation_id),
      action,
      reviewRevision: requiredNumber(payload, "reviewRevision", row.operation_id),
    };
    const result = await transport.resolveDuplicateReview({ ...command, operationId: row.operation_id, eventAt: row.event_at });
    return { kind: "receipt_duplicate_review", result, payload: command };
  }

  if (row.kind === "receipt_price_check") {
    const parsed = receiptPriceCheckCommandSchema.safeParse(payload);
    if (!parsed.success) throw new InvalidOutboxOperationError("Invalid receipt price check");
    const result = await transport.verifyReceiptPrices({ ...parsed.data, operationId: row.operation_id, eventAt: row.event_at });
    return { kind: "receipt_price_check", result, payload: parsed.data };
  }

  if (row.kind === "receipt_line_amount") {
    const paidMinor = requiredNumber(payload, "paidMinor", row.operation_id);
    if (!Number.isInteger(paidMinor)) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid paidMinor`);
    }
    const textEntryCharacters = optionalTextEntryCharacters(payload, row.operation_id);
    const { reviewedRole } = payload;
    if (reviewedRole !== undefined && reviewedRole !== "deposit" && reviewedRole !== "stock") {
      throw new InvalidOutboxOperationError("Invalid receipt role choice");
    }
    const command: ReceiptLineAmountPayload = {
      ...(reviewedRole ? { reviewedRole } : {}),
      draftId: requiredString(payload, "draftId", row.operation_id),
      lineId: requiredString(payload, "lineId", row.operation_id),
      paidMinor,
      ...(textEntryCharacters !== undefined ? { textEntryCharacters } : {}),
      reviewRevision: requiredNumber(payload, "reviewRevision", row.operation_id),
    };
    const result = await transport.updateDraftLineAmount({ ...command, operationId: row.operation_id, eventAt: row.event_at });
    return { kind: "receipt_line_amount", result, payload: command };
  }

  if (row.kind === "receipt_line_quantity") {
    const parsed = receiptLineQuantityCommandSchema.safeParse(payload);
    if (!parsed.success) throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid quantity correction`);
    const result = await transport.updateDraftLineQuantity({ ...parsed.data, operationId: row.operation_id, eventAt: row.event_at });
    return { kind: "receipt_line_quantity", result, payload: parsed.data };
  }

  if (row.kind === "receipt_printed_total") {
    const printedTotalMinor = requiredNumber(payload, "printedTotalMinor", row.operation_id);
    if (!Number.isInteger(printedTotalMinor) || printedTotalMinor < 0) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid printedTotalMinor`);
    }
    const textEntryCharacters = optionalTextEntryCharacters(payload, row.operation_id);
    const command: ReceiptPrintedTotalPayload = {
      draftId: requiredString(payload, "draftId", row.operation_id),
      printedTotalMinor,
      ...(textEntryCharacters !== undefined ? { textEntryCharacters } : {}),
      reviewRevision: requiredNumber(payload, "reviewRevision", row.operation_id),
    };
    const result = await transport.updateDraftPrintedTotal({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "receipt_printed_total", result, payload: command };
  }

  if (row.kind === "receipt_purchase_date") {
    const parsed = receiptPurchaseDateCommandSchema.safeParse(payload);
    if (!parsed.success) throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid purchase date`);
    const result = await transport.updateDraftPurchaseDate({ ...parsed.data, operationId: row.operation_id, eventAt: row.event_at });
    return { kind: "receipt_purchase_date", result, payload: parsed.data };
  }

  if (row.kind === "receipt_product_resolution") {
    const action = requiredString(payload, "action", row.operation_id);
    if (action !== "create" && action !== "create_generic" && action !== "match" && action !== "reject") {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid product resolution action`);
    }
    const productId = payload.productId;
    if (action === "match" && (typeof productId !== "string" || productId.length === 0)) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid productId`);
    }
    const command: ReceiptProductResolutionPayload = {
      draftId: requiredString(payload, "draftId", row.operation_id),
      lineId: requiredString(payload, "lineId", row.operation_id),
      action,
      ...(action === "match" ? { productId: productId as string } : {}),
      reviewRevision: requiredNumber(payload, "reviewRevision", row.operation_id),
      productMatchRevision: requiredNumber(payload, "productMatchRevision", row.operation_id),
    };
    const result = await transport.resolveDraftLineProduct({ ...command, operationId: row.operation_id, eventAt: row.event_at });
    return { kind: "receipt_product_resolution", result, payload: command };
  }

  if (row.kind === "receipt_barcode_lookup") {
    const barcodeType = payload.barcodeType;
    if (barcodeType !== undefined && barcodeType !== "upc_e") {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid barcodeType`);
    }
    const command: ReceiptBarcodeLookupPayload = {
      draftId: requiredString(payload, "draftId", row.operation_id),
      lineId: requiredString(payload, "lineId", row.operation_id),
      barcode: requiredString(payload, "barcode", row.operation_id),
      ...(barcodeType ? { barcodeType } : {}),
      reviewRevision: requiredNumber(payload, "reviewRevision", row.operation_id),
      productMatchRevision: requiredNumber(payload, "productMatchRevision", row.operation_id),
    };
    const result = await transport.lookupDraftLineBarcode({ ...command, operationId: row.operation_id, eventAt: row.event_at });
    return { kind: "receipt_barcode_lookup", result, payload: command };
  }

  if (row.kind === "receipt_external_product_choose") {
    const command: ReceiptExternalProductChoosePayload = {
      draftId: requiredString(payload, "draftId", row.operation_id),
      lineId: requiredString(payload, "lineId", row.operation_id),
      barcode: requiredString(payload, "barcode", row.operation_id),
      reviewRevision: requiredNumber(payload, "reviewRevision", row.operation_id),
      productMatchRevision: requiredNumber(payload, "productMatchRevision", row.operation_id),
    };
    const result = await transport.chooseDraftLineSearchProduct({ ...command, operationId: row.operation_id, eventAt: row.event_at });
    return { kind: "receipt_external_product_choose", result, payload: command };
  }

  if (row.kind === "receipt_recovery_photo_upload") {
    const command = recoveryPhotoUploadPayload(row);
    const result = await transport.uploadRecoveryPhoto({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "receipt_recovery_photo_upload", result, payload: command };
  }

  if (row.kind === "receipt_recovery_assignment") {
    const command: ReceiptRecoveryAssignmentPayload = {
      draftId: requiredString(payload, "draftId", row.operation_id),
      photoId: requiredString(payload, "photoId", row.operation_id),
      candidateId: requiredString(payload, "candidateId", row.operation_id),
      assignmentId: requiredString(payload, "assignmentId", row.operation_id),
      lineId: requiredString(payload, "lineId", row.operation_id),
      productId: requiredString(payload, "productId", row.operation_id),
      reviewRevision: requiredNumber(payload, "reviewRevision", row.operation_id),
      productMatchRevision: requiredNumber(payload, "productMatchRevision", row.operation_id),
    };
    const result = await transport.assignRecoveryCandidate({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "receipt_recovery_assignment", result, payload: command };
  }

  if (row.kind === "receipt_recovery_rejection") {
    const command: ReceiptRecoveryRejectionPayload = {
      draftId: requiredString(payload, "draftId", row.operation_id),
      photoId: requiredString(payload, "photoId", row.operation_id),
      candidateId: requiredString(payload, "candidateId", row.operation_id),
      reviewRevision: requiredNumber(payload, "reviewRevision", row.operation_id),
      productMatchRevision: requiredNumber(payload, "productMatchRevision", row.operation_id),
    };
    const result = await transport.rejectRecoveryCandidate({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "receipt_recovery_rejection", result, payload: command };
  }

  if (row.kind === "receipt_retry_action") {
    const action = requiredString(payload, "action", row.operation_id);
    let command: ReceiptRetryActionPayload;
    if (action === "queued_changes") {
      command = { action };
    } else if (action === "recovery_photo_detection") {
      command = {
        action,
        draftId: requiredString(payload, "draftId", row.operation_id),
        photoId: requiredString(payload, "photoId", row.operation_id),
      };
    } else {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid receipt retry action`);
    }
    const result = await transport.recordReceiptRetryAction({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "receipt_retry_action", result, payload: command };
  }

  if (row.kind === "receipt_review_control_press") {
    const action = requiredString(payload, "action", row.operation_id);
    const parsedAction = receiptReviewControlPressActionSchema.safeParse(action);
    if (!parsedAction.success) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid receipt review control press action`);
    }
    const command: ReceiptReviewControlPressPayload = {
      draftId: requiredString(payload, "draftId", row.operation_id),
      action: parsedAction.data,
    };
    const result = await transport.recordReceiptReviewControlPress({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "receipt_review_control_press", result, payload: command };
  }

  if (row.kind === "stocktake_create") {
    const locationScope = payload.locationScope;
    if (locationScope !== undefined && (typeof locationScope !== "string" || locationScope.trim().length === 0)) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid locationScope`);
    }
    const command: StocktakeCreatePayload = {
      sessionId: requiredString(payload, "sessionId", row.operation_id),
      ...(locationScope !== undefined ? { locationScope } : {}),
    };
    const result = await transport.createStocktake({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "stocktake_create", result, payload: command };
  }

  if (row.kind === "stocktake_apply") {
    const command: StocktakeApplyPayload = {
      sessionId: requiredString(payload, "sessionId", row.operation_id),
    };
    const result = await transport.applyStocktake({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "stocktake_apply", result, payload: command };
  }

  if (row.kind === "stocktake_cancel") {
    const command: StocktakeCancelPayload = {
      sessionId: requiredString(payload, "sessionId", row.operation_id),
    };
    const result = await transport.cancelStocktake({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "stocktake_cancel", result, payload: command };
  }

  if (row.kind === "stocktake_item_update") {
    const action = requiredString(payload, "action", row.operation_id);
    if (action !== "count" && action !== "skip") {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid stocktake action`);
    }
    const expectedState = requiredString(payload, "expectedState", row.operation_id);
    if (expectedState !== "unseen" && expectedState !== "counted" && expectedState !== "skipped") {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid expectedState`);
    }
    const countedRemaining = action === "count" ? requiredNumber(payload, "countedRemaining", row.operation_id) : undefined;
    const expectedCountedRemaining = expectedState === "counted"
      ? requiredNumber(payload, "expectedCountedRemaining", row.operation_id)
      : undefined;
    if (countedRemaining !== undefined && countedRemaining < 0) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid countedRemaining`);
    }
    if (expectedCountedRemaining !== undefined && expectedCountedRemaining < 0) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid expectedCountedRemaining`);
    }
    const command: StocktakeItemUpdatePayload = {
      sessionId: requiredString(payload, "sessionId", row.operation_id),
      itemId: requiredString(payload, "itemId", row.operation_id),
      action,
      ...(countedRemaining !== undefined ? { countedRemaining } : {}),
      expectedState,
      ...(expectedCountedRemaining !== undefined ? { expectedCountedRemaining } : {}),
    };
    const result = await transport.updateStocktakeItem({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "stocktake_item_update", result, payload: command };
  }

  if (row.kind === "consume" || row.kind === "discard") {
    const unit = requiredString(payload, "unit", row.operation_id);
    if (unit !== "piece" && unit !== "g" && unit !== "ml") {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid unit`);
    }
    const expectedRemaining = payload.expectedRemaining;
    if (
      expectedRemaining !== undefined
      && (typeof expectedRemaining !== "number" || !Number.isFinite(expectedRemaining) || expectedRemaining < 0)
    ) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid expectedRemaining`);
    }
    const command: StockActionPayload = {
      lotId: requiredString(payload, "lotId", row.operation_id),
      kind: row.kind,
      ...(expectedRemaining !== undefined ? { expectedRemaining } : {}),
      quantity: requiredNumber(payload, "quantity", row.operation_id),
      unit,
      ...(payload.reason !== undefined ? { reason: payload.reason as StockActionPayload["reason"] } : {}),
      ...(payload.approximate !== undefined ? { approximate: payload.approximate as boolean } : {}),
    };
    if (!stockActionRequestSchema.safeParse({ ...command, operationId: row.operation_id }).success) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid movement evidence`);
    }
    const result = await transport.stockAction({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "stock_action", result, payload: command };
  }

  if (row.kind === "relocate_lot") {
    const command: RelocateLotPayload = {
      lotId: requiredString(payload, "lotId", row.operation_id),
      expectedRemaining: requiredNumber(payload, "expectedRemaining", row.operation_id),
      expectedLocation: payload.expectedLocation as string | null,
      location: payload.location as string | null,
    };
    if (!relocateLotRequestSchema.safeParse({ ...command, operationId: row.operation_id }).success) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid lot relocation`);
    }
    if (!transport.relocateLot) throw new Error("Lot relocation transport is unavailable");
    const result = await transport.relocateLot({ ...command, operationId: row.operation_id, eventAt: row.event_at });
    return { kind: "lot_relocation", result, payload: command };
  }

  if (row.kind === "correction") {
    const unit = requiredString(payload, "unit", row.operation_id);
    if (unit !== "piece" && unit !== "g" && unit !== "ml") {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid unit`);
    }
    const expectedRemaining = requiredNumber(payload, "expectedRemaining", row.operation_id);
    const correctedRemaining = requiredNumber(payload, "correctedRemaining", row.operation_id);
    if (expectedRemaining < 0 || correctedRemaining < 0) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid correction quantity`);
    }
    const command: StockCorrectionPayload = {
      lotId: requiredString(payload, "lotId", row.operation_id),
      expectedRemaining,
      correctedRemaining,
      unit,
    };
    const result = await transport.correctStock({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "stock_correction", result, payload: command };
  }

  if (row.kind === "undo_movement") {
    const command: UndoMovementPayload = {
      movementId: requiredString(payload, "movementId", row.operation_id),
    };
    const result = await transport.undoMovement({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "undo_movement", result, payload: command };
  }

  if (row.kind === "open_lot") {
    const command: OpenLotPayload = {
      lotId: requiredString(payload, "lotId", row.operation_id),
    };
    const result = await transport.openLot({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "open_lot", result, payload: command };
  }

  if (row.kind === "printed_label") {
    const command = printedLabelCommandSchema.safeParse(payload);
    if (!command.success) throw new InvalidOutboxOperationError("Invalid printed label review");
    const result = await transport.recordPrintedExpiry({
      ...command.data, operationId: row.operation_id, eventAt: row.event_at,
    });
    return { kind: "printed_label", result, payload: command.data };
  }

  if (row.kind === "printed_expiry") {
    if (!calendarDate(payload.date)) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid date`);
    }
    const command: PrintedExpiryPayload = {
      lotId: requiredString(payload, "lotId", row.operation_id),
      date: payload.date,
      source: requiredString(payload, "source", row.operation_id),
    };
    const result = await transport.recordPrintedExpiry({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "printed_expiry", result, payload: command };
  }

  if (row.kind === "freshness_assessment") {
    const assessment = payload.assessment;
    if (assessment !== "fresh" && assessment !== "use_soon" && assessment !== "spoiled") {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid freshness assessment`);
    }
    const note = payload.note;
    if (note !== undefined && (typeof note !== "string" || note.trim().length === 0 || note.length > 500)) {
      throw new InvalidOutboxOperationError(`Outbox operation ${row.operation_id} has invalid freshness note`);
    }
    const command: FreshnessAssessmentPayload = {
      lotId: requiredString(payload, "lotId", row.operation_id),
      assessment,
      ...(note !== undefined ? { note } : {}),
    };
    const result = await transport.recordFreshnessAssessment({
      ...command,
      operationId: row.operation_id,
      eventAt: row.event_at,
    });
    return { kind: "freshness_assessment", result, payload: command };
  }

  throw new InvalidOutboxOperationError(`Unsupported outbox operation kind ${row.kind}`);
}

export async function replayOutboxRowsInOrder<T extends OutboxRecord>(
  rows: T[],
  send: (row: T) => Promise<unknown>,
): Promise<{ succeeded: number; failed: number }> {
  let succeeded = 0;
  for (const row of rows) {
    try {
      await send(row);
      succeeded += 1;
    } catch {
      return { succeeded, failed: 1 };
    }
  }
  return { succeeded, failed: 0 };
}

export function isPermanentReplayFailure(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  const status = Number((error as { status?: unknown }).status);
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function replayFailureState(error: unknown): Extract<OutboxState, "pending" | "failed"> {
  return error instanceof InvalidOutboxOperationError || isPermanentReplayFailure(error) ? "failed" : "pending";
}

export function confirmationSessionTransition(result: unknown): "renew" | "complete" {
  if (!result || typeof result !== "object" || !("confirmation" in result)) {
    throw new Error("Confirmation replay returned an invalid result");
  }
  const confirmation = (result as { confirmation?: unknown }).confirmation;
  if (!confirmation || typeof confirmation !== "object" || !("fullyConfirmed" in confirmation)) {
    throw new Error("Confirmation replay returned an invalid confirmation result");
  }
  const fullyConfirmed = (confirmation as { fullyConfirmed?: unknown }).fullyConfirmed;
  if (typeof fullyConfirmed !== "boolean") {
    throw new Error("Confirmation replay returned an invalid fullyConfirmed value");
  }
  return fullyConfirmed ? "complete" : "renew";
}
