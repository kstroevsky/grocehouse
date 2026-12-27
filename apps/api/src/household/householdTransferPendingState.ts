import { printedLabelCommandSchema, receiptPriceCheckCommandSchema, nativeReceiptCommandSchema, parseShoppingCommand, parsePreparationCommand, createManualReceiptDraftRequestSchema, receiptLineQuantityCommandSchema, receiptPurchaseDateCommandSchema } from "@groceries/contracts";
import { canonicalJson } from "../canonicalJson.js";

export const HOUSEHOLD_TRANSFER_PENDING_STATE_CONTENT = "mobile_outbox_v1";

export interface HouseholdTransferPendingOperation {
  operationId: string;
  kind: string;
  payloadJson: string;
  payloadHash: string;
  eventAt: string;
  state: "pending" | "failed";
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

export interface HouseholdTransferPendingState {
  content: typeof HOUSEHOLD_TRANSFER_PENDING_STATE_CONTENT;
  memberId: string;
  operations: HouseholdTransferPendingOperation[];
}

const SUPPORTED_PENDING_KINDS = new Set([
  "preparation_command",
  "shopping_command",
  "receipt_draft_create",
  "receipt_native_create",
  "receipt_manual_draft_create",
  "receipt_manual_intake_recover",
  "confirm_purchase",
  "receipt_duplicate_review",
  "receipt_line_amount",
  "receipt_price_check",
  "receipt_line_quantity",
  "receipt_printed_total",
  "receipt_purchase_date",
  "receipt_product_resolution",
  "receipt_barcode_lookup",
  "receipt_external_product_choose",
  "receipt_recovery_assignment",
  "receipt_recovery_rejection",
  "receipt_recovery_photo_upload",
  "receipt_retry_action",
  "receipt_review_control_press",
  "stocktake_create",
  "stocktake_apply",
  "stocktake_cancel",
  "stocktake_item_update",
  "consume",
  "discard",
  "correction",
  "undo_movement",
  "open_lot",
  "printed_expiry",
  "printed_label",
  "freshness_assessment",
]);

function pendingPayloadDigest(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

function decodePendingOperation(value: unknown, index: number): HouseholdTransferPendingOperation {
  const label = `pending operations[${index}]`;
  const row = objectValue(value, label);
  const operationId = requiredString(row.operationId, `${label}.operationId`);
  const kind = requiredString(row.kind, `${label}.kind`);
  if (!SUPPORTED_PENDING_KINDS.has(kind)) throw new Error(`${label}.kind ${kind} is unsupported`);
  const payloadJson = requiredString(row.payloadJson, `${label}.payloadJson`);
  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(payloadJson);
  } catch {
    throw new Error(`${label}.payloadJson must contain valid JSON`);
  }
  if (canonicalJson(parsedPayload) !== payloadJson) throw new Error(`${label}.payloadJson must use canonical JSON`);
  if (kind === "printed_label" && !printedLabelCommandSchema.safeParse(parsedPayload).success) {
    throw new Error("Invalid pending printed label review");
  }
  if (kind === "receipt_native_create") {
    const command = nativeReceiptCommandSchema.safeParse(parsedPayload);
    if (!command.success || operationId !== `receipt-draft:${command.data.sessionId}`) {
      throw new Error("Invalid pending native receipt evidence");
    }
  }
  if (kind === "receipt_draft_create" && parsedPayload && Object.hasOwn(parsedPayload, "nativeSubmission")) {
    throw new Error("Image-only receipt cannot contain native evidence");
  }
  if (kind === "receipt_price_check" && !receiptPriceCheckCommandSchema.safeParse(parsedPayload).success) {
    throw new Error("Invalid pending receipt price check");
  }
  if (kind === "receipt_line_quantity" && !receiptLineQuantityCommandSchema.safeParse(parsedPayload).success) {
    throw new Error(`${label} has invalid receipt quantity correction data`);
  }
  if (kind === "receipt_purchase_date" && !receiptPurchaseDateCommandSchema.safeParse(parsedPayload).success) {
    throw new Error(`${label} has invalid receipt purchase date data`);
  }
  if (kind === "receipt_manual_draft_create") {
    const payload = objectValue(parsedPayload, `${label}.payloadJson`);
    const sessionId = requiredString(payload.sessionId, `${label}.sessionId`);
    if (operationId !== `receipt-manual:${sessionId}` || operationId.length > 200
      || Object.keys(payload).some((key) => key !== "sessionId" && key !== "evidence")
      || !createManualReceiptDraftRequestSchema.omit({ operationId: true }).safeParse(payload.evidence).success) {
      throw new Error(`${label} has invalid manual purchase data`);
    }
  }
  if (kind === "receipt_manual_intake_recover") {
    const payload = objectValue(parsedPayload, `${label}.payloadJson`);
    const sessionId = requiredString(payload.sessionId, `${label}.sessionId`);
    const uri = requiredString(payload.uri, `${label}.uri`);
    requiredString(payload.originalName, `${label}.originalName`);
    if (operationId !== `receipt-manual-recovery:${sessionId}` || operationId.length > 200 || uri === "manual:purchase"
      || Object.keys(payload).some(key => !["sessionId", "uri", "originalName", "evidence"].includes(key))
      || !createManualReceiptDraftRequestSchema.omit({ operationId: true }).safeParse(payload.evidence).success) {
      throw new Error(`${label} has invalid manual receipt recovery data`);
    }
  }
  const payloadHash = requiredString(row.payloadHash, `${label}.payloadHash`);
  if (payloadHash !== pendingPayloadDigest(payloadJson)) throw new Error(`${label}.payloadHash does not match payloadJson`);
  const eventAt = requiredString(row.eventAt, `${label}.eventAt`);
  if (kind === "preparation_command" && !parsePreparationCommand(parsedPayload, operationId, eventAt)) {
    throw new Error(`${label} has invalid preparation command data`);
  }
  if (kind === "shopping_command" && !parseShoppingCommand(parsedPayload, operationId, eventAt)) {
    throw new Error(`${label} has invalid shopping command data`);
  }
  const createdAt = requiredString(row.createdAt, `${label}.createdAt`);
  if (row.state !== "pending" && row.state !== "failed") throw new Error(`${label}.state is unsupported`);
  if (typeof row.attempts !== "number" || !Number.isSafeInteger(row.attempts) || row.attempts < 0) {
    throw new Error(`${label}.attempts must be a non-negative safe integer`);
  }
  if (row.lastError !== null && typeof row.lastError !== "string") throw new Error(`${label}.lastError must be a string or null`);
  return {
    operationId,
    kind,
    payloadJson,
    payloadHash,
    eventAt,
    state: row.state,
    attempts: row.attempts,
    lastError: row.lastError,
    createdAt,
  };
}

export function decodeHouseholdTransferPendingOperations(input: unknown): HouseholdTransferPendingOperation[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Error("pendingOperations must be an array");
  const operations = input.map(decodePendingOperation);
  const seen = new Set<string>();
  let receiptCreationCount = 0;
  let preparationCount = 0;
  let shoppingCount = 0;
  for (const operation of operations) {
    if (seen.has(operation.operationId)) throw new Error(`pending operation ${operation.operationId} is duplicated`);
    seen.add(operation.operationId);
    if (operation.kind === "preparation_command") preparationCount += 1;
    if (operation.kind === "shopping_command") shoppingCount += 1;
    if (operation.kind === "receipt_draft_create" || operation.kind === "receipt_native_create" || operation.kind === "receipt_manual_draft_create" || operation.kind === "receipt_manual_intake_recover") receiptCreationCount += 1;
  }
  if (shoppingCount > 1) throw new Error("Pending transfer state contains multiple shopping commands");
  if (preparationCount > 1) throw new Error("Pending transfer state contains multiple preparation commands");
  if (receiptCreationCount > 1) throw new Error("Pending transfer state contains multiple active receipt sessions");
  return operations;
}

export function createHouseholdTransferPendingState(
  memberId: string,
  pendingOperations: unknown,
): HouseholdTransferPendingState {
  return {
    content: HOUSEHOLD_TRANSFER_PENDING_STATE_CONTENT,
    memberId: requiredString(memberId, "pendingState.memberId"),
    operations: decodeHouseholdTransferPendingOperations(pendingOperations),
  };
}

export function decodeHouseholdTransferPendingState(
  input: unknown,
  expectedMemberId?: string,
): HouseholdTransferPendingState {
  const root = objectValue(input, "pendingState");
  if (root.content !== HOUSEHOLD_TRANSFER_PENDING_STATE_CONTENT) throw new Error("pendingState.content is unsupported");
  const memberId = requiredString(root.memberId, "pendingState.memberId");
  if (expectedMemberId && memberId !== expectedMemberId) throw new Error("pendingState belongs to another member");
  return {
    content: HOUSEHOLD_TRANSFER_PENDING_STATE_CONTENT,
    memberId,
    operations: decodeHouseholdTransferPendingOperations(root.operations),
  };
}
