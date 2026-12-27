import type { ReceiptLineCandidate } from "@groceries/domain";
import { globalGtin } from "@groceries/contracts";
import type { ReceiptPriceCheckCommand, ReviewedReceiptRole, ReceiptLineQuantityCorrection, ReceiptReviewControlPressAction } from "@groceries/contracts";
import type {
  ExternalProductCandidate,
  ProductDetail,
  ProductOption,
  RecoveryCandidate,
  RecoveryPhoto,
  ReviewDraft,
} from "../../api";
import type { ReceiptReviewControlPressPayload, ReceiptRetryActionPayload } from "../../offline/outbox";
import type {
  ReceiptProductLookupOperationKind,
  ReceiptProductLookupResult,
  ReceiptRecoveryOperationKind,
  ReceiptReviewOperationKind,
} from "./receiptQueue";

interface ReceiptSessionIdentity {
  id: string;
  server_draft_id: string | null;
}

interface ReceiptReviewQueue {
  recordReviewControlPress(payload: ReceiptReviewControlPressPayload): Promise<void>;
  recordRetryAction(payload: ReceiptRetryActionPayload): Promise<void>;
  queueReviewEdit(
    kind: ReceiptReviewOperationKind,
    payload: { draftId: string } & Record<string, unknown>,
  ): Promise<ReviewDraft | null>;
  queueProductLookup(
    kind: ReceiptProductLookupOperationKind,
    payload: {
      draftId: string;
      lineId: string;
      barcode: string;
      barcodeType?: "upc_e";
      reviewRevision: number;
      productMatchRevision: number;
    },
  ): Promise<ReceiptProductLookupResult | null>;
  queueRecoveryEvidenceMutation(
    kind: ReceiptRecoveryOperationKind,
    payload: { draftId: string } & Record<string, unknown>,
  ): Promise<boolean>;
}

export interface ReceiptReviewWorkflowRuntime {
  currentSession(): ReceiptSessionIdentity | null;
  currentDraft(): ReviewDraft | null;
  isCurrentDraft(sessionId: string, draftId: string): boolean;
  queue: ReceiptReviewQueue;
  fetchProductDetail(productId: string): Promise<ProductDetail>;
  searchExternalProducts(draftId: string, lineId: string, query: string): Promise<{
    products: ExternalProductCandidate[];
    cacheHit: boolean;
  }>;
  importExternalProduct(barcode: string): Promise<{
    barcode: string;
    product: ProductOption | null;
    cacheHit: boolean;
  }>;
  fetchRecoveryPhotos(draftId: string, signal?: AbortSignal): Promise<RecoveryPhoto[]>;
  retryRecoveryPhotoDetection(draftId: string, photoId: string): Promise<RecoveryPhoto>;
  hasRecoveryPhotos(): boolean;
  updateActiveDraft(draft: ReviewDraft): void;
  replaceRecoveryPhotos(draftId: string, photos: RecoveryPhoto[]): void;
  setProductDetail(detail: ProductDetail | null): void;
  setMatchingLineId(lineId: string | null): void;
  setProductSearch(query: string): void;
  setMessage(message: string): void;
  nextClientId(prefix: "assignment"): string;
}

function activeContext(runtime: ReceiptReviewWorkflowRuntime) {
  const draft = runtime.currentDraft();
  const session = runtime.currentSession();
  if (!draft || !session || draft.id !== session.server_draft_id) return null;
  return { draft, sessionId: session.id, draftId: draft.id };
}

export function createReceiptReviewWorkflow(runtime: ReceiptReviewWorkflowRuntime) {
  async function recordControlPress(action: ReceiptReviewControlPressAction): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    await runtime.queue.recordReviewControlPress({ draftId: context.draftId, action });
  }

  async function savePrintedTotal(printedTotalMinor: number, textEntryCharacters: number): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    const updated = await runtime.queue.queueReviewEdit("receipt_printed_total", {
      draftId: context.draftId,
      printedTotalMinor,
      textEntryCharacters,
      reviewRevision: context.draft.reviewRevision,
    });
    if (!updated || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(updated);
    runtime.setMessage("Updated printed receipt total");
  }

  async function savePurchaseDate(purchasedAt: string): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    const updated = await runtime.queue.queueReviewEdit("receipt_purchase_date", {
      draftId: context.draftId,
      purchasedAt,
      reviewRevision: context.draft.reviewRevision,
    });
    if (!updated || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(updated);
    runtime.setMessage("Updated purchase date");
  }

  async function verifyPrices(command: ReceiptPriceCheckCommand): Promise<void> {
    const context = activeContext(runtime);
    if (!context || context.draftId !== command.draftId || context.draft.reviewRevision !== command.reviewRevision) {
      throw new Error("Receipt changed. Check the prices again.");
    }
    const updated = await runtime.queue.queueReviewEdit("receipt_price_check", command);
    if (!updated || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(updated);
    runtime.setMessage(`Verified ${command.lineIds.length} prices`);
  }

  async function saveReviewedAmount(
    line: ReceiptLineCandidate,
    paidMinor: number,
    textEntryCharacters: number,
    reviewedRole?: ReviewedReceiptRole,
  ): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    const updated = await runtime.queue.queueReviewEdit("receipt_line_amount", {
      draftId: context.draftId,
      lineId: line.id,
      paidMinor,
      ...(reviewedRole ? { reviewedRole } : {}),
      textEntryCharacters,
      reviewRevision: context.draft.reviewRevision,
    });
    if (!updated || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(updated);
    runtime.setMessage(`Reviewed ${line.rawText}`);
  }

  async function saveReviewedQuantity(line: ReceiptLineCandidate, correction: ReceiptLineQuantityCorrection, reviewRevision: number): Promise<void> {
    const context = activeContext(runtime);
    if (!context || context.draft.reviewRevision !== reviewRevision) {
      throw new Error("Receipt changed while editing. Cancel and reopen the quantity editor.");
    }
    const updated = await runtime.queue.queueReviewEdit("receipt_line_quantity", {
      draftId: context.draftId,
      lineId: line.id,
      ...correction,
      reviewRevision,
    });
    if (!updated || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(updated);
    runtime.setMessage(correction.verifiedPaidMinor !== undefined
      ? `Reviewed one item and amount for ${line.rawText}`
      : `Corrected quantity for ${line.rawText}`);
  }

  async function rememberProductIdentity(
    line: ReceiptLineCandidate,
    action: "create" | "create_generic",
  ): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    const updated = await runtime.queue.queueReviewEdit("receipt_product_resolution", {
      draftId: context.draftId,
      lineId: line.id,
      action,
      reviewRevision: context.draft.reviewRevision,
      productMatchRevision: context.draft.productMatchRevision,
    });
    if (!updated || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(updated);
    runtime.setProductDetail(null);
    runtime.setMatchingLineId(null);
    runtime.setMessage(action === "create_generic"
      ? `${line.rawText} will be saved as a generic food after purchase confirmation`
      : `${line.rawText} will be remembered after purchase confirmation`);
  }

  async function matchProductIdentity(line: ReceiptLineCandidate, product: ProductOption): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    const updated = await runtime.queue.queueReviewEdit("receipt_product_resolution", {
      draftId: context.draftId,
      lineId: line.id,
      action: "match",
      productId: product.id,
      reviewRevision: context.draft.reviewRevision,
      productMatchRevision: context.draft.productMatchRevision,
    });
    if (!updated || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(updated);
    const detail = await runtime.fetchProductDetail(product.id);
    if (!runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.setProductDetail(detail);
    runtime.setMatchingLineId(null);
    runtime.setProductSearch("");
    runtime.setMessage(`Matched ${line.rawText} to ${product.displayName}`);
  }

  async function lookupProductBarcode(
    line: ReceiptLineCandidate,
    barcode: string,
    barcodeType?: "upc_e",
  ): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    // Keep the scanner payload intact for replay, but do not queue an unusable lookup.
    globalGtin(barcode, barcodeType);
    const result = await runtime.queue.queueProductLookup("receipt_barcode_lookup", {
      draftId: context.draftId,
      lineId: line.id,
      barcode,
      ...(barcodeType ? { barcodeType } : {}),
      reviewRevision: context.draft.reviewRevision,
      productMatchRevision: context.draft.productMatchRevision,
    });
    if (!result || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(result.draft);
    runtime.setProductDetail(result.product ?? null);
    runtime.setMatchingLineId(null);
    runtime.setMessage(result.product
      ? `Exact GTIN match · ${result.product.product.displayName}${result.cacheHit ? " · cached" : ""}`
      : `No exact product record for ${barcode}. ${line.rawText} remains unresolved.`);
  }

  async function searchExternalProducts(
    line: ReceiptLineCandidate,
    query: string,
  ): Promise<ExternalProductCandidate[]> {
    const context = activeContext(runtime);
    if (!context) return [];
    const result = await runtime.searchExternalProducts(context.draftId, line.id, query);
    if (!runtime.isCurrentDraft(context.sessionId, context.draftId)) return [];
    runtime.setMessage(
      `${result.products.length} Open Food Facts candidate${result.products.length === 1 ? "" : "s"} found${result.cacheHit ? " · cached" : ""}`,
    );
    return result.products;
  }

  async function chooseExternalProduct(
    line: ReceiptLineCandidate,
    product: ExternalProductCandidate,
  ): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    const result = await runtime.queue.queueProductLookup("receipt_external_product_choose", {
      draftId: context.draftId,
      lineId: line.id,
      barcode: product.barcode,
      reviewRevision: context.draft.reviewRevision,
      productMatchRevision: context.draft.productMatchRevision,
    });
    if (!result || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(result.draft);
    runtime.setProductDetail(result.product ?? null);
    runtime.setMatchingLineId(null);
    runtime.setMessage(result.product
      ? `Selected exact catalogue match · ${result.product.product.displayName}`
      : `The catalogue record for ${product.barcode} could not be verified. The line remains unresolved.`);
  }

  async function importExternalProductForRecovery(product: ExternalProductCandidate): Promise<ProductOption | null> {
    const context = activeContext(runtime);
    if (!context) return null;
    const result = await runtime.importExternalProduct(product.barcode);
    if (!runtime.isCurrentDraft(context.sessionId, context.draftId)) return null;
    runtime.setMessage(result.product
      ? `Verified catalogue product · ${result.product.displayName}${result.cacheHit ? " · cached" : ""}`
      : `The catalogue record for ${product.barcode} could not be verified.`);
    return result.product;
  }

  async function rejectProductIdentity(line: ReceiptLineCandidate): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    const updated = await runtime.queue.queueReviewEdit("receipt_product_resolution", {
      draftId: context.draftId,
      lineId: line.id,
      action: "reject",
      reviewRevision: context.draft.reviewRevision,
      productMatchRevision: context.draft.productMatchRevision,
    });
    if (!updated || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(updated);
    if (runtime.hasRecoveryPhotos()) {
      const photos = await runtime.fetchRecoveryPhotos(context.draftId);
      if (!runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
      runtime.replaceRecoveryPhotos(context.draftId, photos);
    }
    runtime.setProductDetail(null);
    runtime.setMatchingLineId(line.id);
    runtime.setProductSearch("");
    runtime.setMessage(`${line.rawText} marked as the wrong product`);
  }

  async function refreshRecoveryEvidence(): Promise<boolean> {
    const context = activeContext(runtime);
    if (!context) return false;
    const photos = await runtime.fetchRecoveryPhotos(context.draftId);
    if (runtime.isCurrentDraft(context.sessionId, context.draftId)) {
      runtime.replaceRecoveryPhotos(context.draftId, photos);
      runtime.setMessage("Recovery evidence refreshed");
    }
    return true;
  }

  async function pollRecoveryEvidence(signal?: AbortSignal): Promise<boolean> {
    const context = activeContext(runtime);
    if (!context || signal?.aborted) return false;
    const photos = await runtime.fetchRecoveryPhotos(context.draftId, signal);
    if (signal?.aborted || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return false;
    runtime.replaceRecoveryPhotos(context.draftId, photos);
    return true;
  }

  async function retryRecoveryPhotoDetection(photo: RecoveryPhoto): Promise<boolean> {
    const context = activeContext(runtime);
    if (!context) return false;
    await runtime.queue.recordRetryAction({
      action: "recovery_photo_detection",
      draftId: context.draftId,
      photoId: photo.clientPhotoId,
    });
    await runtime.retryRecoveryPhotoDetection(context.draftId, photo.clientPhotoId);
    const photos = await runtime.fetchRecoveryPhotos(context.draftId);
    if (runtime.isCurrentDraft(context.sessionId, context.draftId)) {
      runtime.replaceRecoveryPhotos(context.draftId, photos);
      runtime.setMessage("Package detection retried");
    }
    return true;
  }

  async function assignRecoveryEvidence(args: {
    photo: RecoveryPhoto;
    candidate: RecoveryCandidate;
    line: ReceiptLineCandidate;
    productId: string;
  }): Promise<boolean> {
    const context = activeContext(runtime);
    if (!context) return false;
    const assigned = await runtime.queue.queueRecoveryEvidenceMutation("receipt_recovery_assignment", {
      draftId: context.draftId,
      photoId: args.photo.clientPhotoId,
      candidateId: args.candidate.clientCandidateId,
      assignmentId: runtime.nextClientId("assignment"),
      lineId: args.line.id,
      productId: args.productId,
      reviewRevision: context.draft.reviewRevision,
      productMatchRevision: context.draft.productMatchRevision,
    });
    if (assigned && runtime.isCurrentDraft(context.sessionId, context.draftId)) {
      runtime.setMessage(`Assigned package evidence to ${args.line.rawText}`);
    }
    return assigned;
  }

  async function rejectRecoveryEvidence(
    photo: RecoveryPhoto,
    candidate: RecoveryCandidate,
  ): Promise<boolean> {
    const context = activeContext(runtime);
    if (!context) return false;
    const rejected = await runtime.queue.queueRecoveryEvidenceMutation("receipt_recovery_rejection", {
      draftId: context.draftId,
      photoId: photo.clientPhotoId,
      candidateId: candidate.clientCandidateId,
      reviewRevision: context.draft.reviewRevision,
      productMatchRevision: context.draft.productMatchRevision,
    });
    if (rejected && runtime.isCurrentDraft(context.sessionId, context.draftId)) {
      runtime.setMessage("Package detection rejected");
    }
    return rejected;
  }

  async function decideDuplicate(action: "same_purchase" | "distinct_purchase"): Promise<void> {
    const context = activeContext(runtime);
    if (!context) return;
    const updated = await runtime.queue.queueReviewEdit("receipt_duplicate_review", {
      draftId: context.draftId,
      action,
      reviewRevision: context.draft.reviewRevision,
    });
    if (!updated || !runtime.isCurrentDraft(context.sessionId, context.draftId)) return;
    runtime.updateActiveDraft(updated);
    runtime.setMessage(action === "same_purchase" ? "Marked as the same purchase" : "Marked as a different purchase");
  }

  return {
    recordControlPress,
    savePrintedTotal,
    savePurchaseDate,
    verifyPrices,
    saveReviewedAmount,
    saveReviewedQuantity,
    rememberProductIdentity,
    matchProductIdentity,
    lookupProductBarcode,
    searchExternalProducts,
    chooseExternalProduct,
    importExternalProductForRecovery,
    rejectProductIdentity,
    refreshRecoveryEvidence,
    pollRecoveryEvidence,
    retryRecoveryPhotoDetection,
    assignRecoveryEvidence,
    rejectRecoveryEvidence,
    decideDuplicate,
  };
}
