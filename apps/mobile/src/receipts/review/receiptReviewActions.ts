import type { ReceiptLineCandidate } from "@groceries/domain";
import type { ReceiptPriceCheckCommand, ReviewedReceiptRole, ReceiptLineQuantityCorrection, ReceiptReviewControlPressAction } from "@groceries/contracts";
import type {
  ExternalProductCandidate,
  ProductOption,
  RecoveryCandidate,
  RecoveryPhoto,
} from "../../api";

interface ReceiptReviewActionWorkflow {
  recordControlPress(action: ReceiptReviewControlPressAction): Promise<void>;
  refreshRecoveryEvidence(): Promise<boolean>;
  pollRecoveryEvidence(signal?: AbortSignal): Promise<boolean>;
  retryRecoveryPhotoDetection(photo: RecoveryPhoto): Promise<boolean>;
  assignRecoveryEvidence(args: {
    photo: RecoveryPhoto;
    candidate: RecoveryCandidate;
    line: ReceiptLineCandidate;
    productId: string;
  }): Promise<boolean>;
  rejectRecoveryEvidence(photo: RecoveryPhoto, candidate: RecoveryCandidate): Promise<boolean>;
  savePrintedTotal(printedTotalMinor: number, textEntryCharacters: number): Promise<void>;
  savePurchaseDate(purchasedAt: string): Promise<void>;
  verifyPrices(command: ReceiptPriceCheckCommand): Promise<void>;
  saveReviewedAmount(line: ReceiptLineCandidate, paidMinor: number, textEntryCharacters: number, reviewedRole?: ReviewedReceiptRole): Promise<void>;
  saveReviewedQuantity(line: ReceiptLineCandidate, correction: ReceiptLineQuantityCorrection, reviewRevision: number): Promise<void>;
  rememberProductIdentity(line: ReceiptLineCandidate, action: "create" | "create_generic"): Promise<void>;
  matchProductIdentity(line: ReceiptLineCandidate, product: ProductOption): Promise<void>;
  lookupProductBarcode(line: ReceiptLineCandidate, barcode: string, barcodeType?: "upc_e"): Promise<void>;
  searchExternalProducts(line: ReceiptLineCandidate, query: string): Promise<ExternalProductCandidate[]>;
  chooseExternalProduct(line: ReceiptLineCandidate, product: ExternalProductCandidate): Promise<void>;
  importExternalProductForRecovery(product: ExternalProductCandidate): Promise<ProductOption | null>;
  rejectProductIdentity(line: ReceiptLineCandidate): Promise<void>;
  decideDuplicate(action: "same_purchase" | "distinct_purchase"): Promise<void>;
}

interface ReceiptConfirmationActionWorkflow {
  resumeReview(): Promise<void>;
  confirmPurchase(): Promise<void>;
  recoverConfirmation(): Promise<void>;
}

export interface ReceiptReviewActionsRuntime {
  runBusy(work: () => Promise<void>): Promise<boolean>;
  isCachedReview?(): boolean;
  review: ReceiptReviewActionWorkflow;
  confirmation: ReceiptConfirmationActionWorkflow;
}

export function createReceiptReviewActions(runtime: ReceiptReviewActionsRuntime) {
  async function runEditableReview(work: () => Promise<void>): Promise<boolean> {
    if (runtime.isCachedReview?.()) return false;
    return runtime.runBusy(async () => {
      if (!runtime.isCachedReview?.()) await work();
    });
  }

  async function recordControlPress(action: ReceiptReviewControlPressAction): Promise<void> {
    if (runtime.isCachedReview?.()) return;
    await runtime.review.recordControlPress(action);
  }

  async function refreshRecoveryEvidence(): Promise<boolean> {
    await recordControlPress("refresh_recovery_evidence");
    return runEditableReview(async () => {
      await runtime.review.refreshRecoveryEvidence();
    });
  }

  async function pollRecoveryEvidence(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || runtime.isCachedReview?.()) return false;
    try {
      return await runtime.review.pollRecoveryEvidence(signal);
    } catch {
      return false;
    }
  }

  async function retryRecoveryPhotoDetection(photo: RecoveryPhoto): Promise<boolean> {
    await recordControlPress("retry_recovery_photo_detection");
    let retried = false;
    const completed = await runEditableReview(async () => {
      retried = await runtime.review.retryRecoveryPhotoDetection(photo);
    });
    return completed && retried;
  }

  async function assignRecoveryEvidence(args: {
    photo: RecoveryPhoto;
    candidate: RecoveryCandidate;
    line: ReceiptLineCandidate;
    productId: string;
  }): Promise<boolean> {
    await recordControlPress("assign_recovery_evidence");
    let assigned = false;
    const completed = await runEditableReview(async () => {
      assigned = await runtime.review.assignRecoveryEvidence(args);
    });
    return completed && assigned;
  }

  async function rejectRecoveryEvidence(photo: RecoveryPhoto, candidate: RecoveryCandidate): Promise<boolean> {
    await recordControlPress("reject_recovery_evidence");
    let rejected = false;
    const completed = await runEditableReview(async () => {
      rejected = await runtime.review.rejectRecoveryEvidence(photo, candidate);
    });
    return completed && rejected;
  }

  async function savePrintedTotal(printedTotalMinor: number, textEntryCharacters: number): Promise<void> {
    await recordControlPress("save_printed_total");
    await runEditableReview(() => runtime.review.savePrintedTotal(printedTotalMinor, textEntryCharacters));
  }

  async function savePurchaseDate(purchasedAt: string): Promise<void> {
    await recordControlPress("save_purchase_date");
    await runEditableReview(() => runtime.review.savePurchaseDate(purchasedAt));
  }

  async function saveReviewedAmount(
    line: ReceiptLineCandidate,
    paidMinor: number,
    textEntryCharacters: number,
    reviewedRole?: ReviewedReceiptRole,
  ): Promise<void> {
    await recordControlPress("save_reviewed_amount");
    await runEditableReview(() => runtime.review.saveReviewedAmount(line, paidMinor, textEntryCharacters, reviewedRole));
  }

  async function saveReviewedQuantity(line: ReceiptLineCandidate, correction: ReceiptLineQuantityCorrection, reviewRevision: number): Promise<boolean> {
    await recordControlPress("save_reviewed_quantity");
    return runEditableReview(() => runtime.review.saveReviewedQuantity(line, correction, reviewRevision));
  }

  async function rememberProductIdentity(line: ReceiptLineCandidate): Promise<void> {
    await recordControlPress("create_product");
    await runEditableReview(() => runtime.review.rememberProductIdentity(line, "create"));
  }

  async function rememberGenericProductIdentity(line: ReceiptLineCandidate): Promise<void> {
    await recordControlPress("create_generic_product");
    await runEditableReview(() => runtime.review.rememberProductIdentity(line, "create_generic"));
  }

  async function matchProductIdentity(line: ReceiptLineCandidate, product: ProductOption): Promise<void> {
    await recordControlPress("match_product");
    await runEditableReview(() => runtime.review.matchProductIdentity(line, product));
  }

  async function lookupProductBarcode(
    line: ReceiptLineCandidate,
    barcode: string,
    barcodeType?: "upc_e",
  ): Promise<void> {
    await runEditableReview(() => runtime.review.lookupProductBarcode(line, barcode, barcodeType));
  }

  async function searchExternalProducts(
    line: ReceiptLineCandidate,
    query: string,
  ): Promise<ExternalProductCandidate[]> {
    await recordControlPress("search_external_products");
    let found: ExternalProductCandidate[] = [];
    await runEditableReview(async () => {
      found = await runtime.review.searchExternalProducts(line, query);
    });
    return found;
  }

  async function chooseExternalProduct(line: ReceiptLineCandidate, product: ExternalProductCandidate): Promise<void> {
    await recordControlPress("choose_external_product");
    await runEditableReview(() => runtime.review.chooseExternalProduct(line, product));
  }

  async function importExternalProductForRecovery(product: ExternalProductCandidate): Promise<ProductOption | null> {
    await recordControlPress("import_external_product_for_recovery");
    let imported: ProductOption | null = null;
    await runEditableReview(async () => {
      imported = await runtime.review.importExternalProductForRecovery(product);
    });
    return imported;
  }

  async function rejectProductIdentity(line: ReceiptLineCandidate): Promise<void> {
    await recordControlPress("reject_product");
    await runEditableReview(() => runtime.review.rejectProductIdentity(line));
  }

  async function decideDuplicate(action: "same_purchase" | "distinct_purchase"): Promise<void> {
    await recordControlPress("decide_duplicate");
    await runEditableReview(() => runtime.review.decideDuplicate(action));
  }

  async function resumeReview(): Promise<void> {
    await runtime.runBusy(() => runtime.confirmation.resumeReview());
  }

  async function confirmPurchase(): Promise<void> {
    await recordControlPress("confirm_purchase");
    await runEditableReview(() => runtime.confirmation.confirmPurchase());
  }

  async function recoverConfirmation(): Promise<void> {
    await recordControlPress("recover_confirmation");
    await runEditableReview(() => runtime.confirmation.recoverConfirmation());
  }

  return {
    refreshRecoveryEvidence,
    pollRecoveryEvidence,
    retryRecoveryPhotoDetection,
    assignRecoveryEvidence,
    rejectRecoveryEvidence,
    savePrintedTotal,
    savePurchaseDate,
    verifyPrices: (command: ReceiptPriceCheckCommand) => runEditableReview(() => runtime.review.verifyPrices(command)),
    saveReviewedAmount,
    saveReviewedQuantity,
    rememberProductIdentity,
    rememberGenericProductIdentity,
    matchProductIdentity,
    lookupProductBarcode,
    searchExternalProducts,
    chooseExternalProduct,
    importExternalProductForRecovery,
    rejectProductIdentity,
    decideDuplicate,
    resumeReview,
    confirmPurchase,
    recoverConfirmation,
  };
}
