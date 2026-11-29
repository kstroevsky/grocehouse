import type { ReceiptLineCandidate } from "@groceries/domain";
import type {
  ExternalProductCandidate,
  ProductOption,
  RecoveryCandidate,
  RecoveryPhoto,
} from "../../api";

interface ReceiptReviewActionWorkflow {
  refreshRecoveryEvidence(): Promise<boolean>;
  retryRecoveryPhotoDetection(photo: RecoveryPhoto): Promise<boolean>;
  assignRecoveryEvidence(args: {
    photo: RecoveryPhoto;
    candidate: RecoveryCandidate;
    line: ReceiptLineCandidate;
    productId: string;
  }): Promise<boolean>;
  rejectRecoveryEvidence(photo: RecoveryPhoto, candidate: RecoveryCandidate): Promise<boolean>;
  savePrintedTotal(printedTotalMinor: number): Promise<void>;
  saveReviewedAmount(line: ReceiptLineCandidate, paidMinor: number): Promise<void>;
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
  review: ReceiptReviewActionWorkflow;
  confirmation: ReceiptConfirmationActionWorkflow;
}

export function createReceiptReviewActions(runtime: ReceiptReviewActionsRuntime) {
  async function refreshRecoveryEvidence(): Promise<boolean> {
    return runtime.runBusy(async () => {
      await runtime.review.refreshRecoveryEvidence();
    });
  }

  async function retryRecoveryPhotoDetection(photo: RecoveryPhoto): Promise<boolean> {
    let retried = false;
    const completed = await runtime.runBusy(async () => {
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
    let assigned = false;
    const completed = await runtime.runBusy(async () => {
      assigned = await runtime.review.assignRecoveryEvidence(args);
    });
    return completed && assigned;
  }

  async function rejectRecoveryEvidence(photo: RecoveryPhoto, candidate: RecoveryCandidate): Promise<boolean> {
    let rejected = false;
    const completed = await runtime.runBusy(async () => {
      rejected = await runtime.review.rejectRecoveryEvidence(photo, candidate);
    });
    return completed && rejected;
  }

  async function savePrintedTotal(printedTotalMinor: number): Promise<void> {
    await runtime.runBusy(() => runtime.review.savePrintedTotal(printedTotalMinor));
  }

  async function saveReviewedAmount(line: ReceiptLineCandidate, paidMinor: number): Promise<void> {
    await runtime.runBusy(() => runtime.review.saveReviewedAmount(line, paidMinor));
  }

  async function rememberProductIdentity(line: ReceiptLineCandidate): Promise<void> {
    await runtime.runBusy(() => runtime.review.rememberProductIdentity(line, "create"));
  }

  async function rememberGenericProductIdentity(line: ReceiptLineCandidate): Promise<void> {
    await runtime.runBusy(() => runtime.review.rememberProductIdentity(line, "create_generic"));
  }

  async function matchProductIdentity(line: ReceiptLineCandidate, product: ProductOption): Promise<void> {
    await runtime.runBusy(() => runtime.review.matchProductIdentity(line, product));
  }

  async function lookupProductBarcode(
    line: ReceiptLineCandidate,
    barcode: string,
    barcodeType?: "upc_e",
  ): Promise<void> {
    await runtime.runBusy(() => runtime.review.lookupProductBarcode(line, barcode, barcodeType));
  }

  async function searchExternalProducts(
    line: ReceiptLineCandidate,
    query: string,
  ): Promise<ExternalProductCandidate[]> {
    let found: ExternalProductCandidate[] = [];
    await runtime.runBusy(async () => {
      found = await runtime.review.searchExternalProducts(line, query);
    });
    return found;
  }

  async function chooseExternalProduct(line: ReceiptLineCandidate, product: ExternalProductCandidate): Promise<void> {
    await runtime.runBusy(() => runtime.review.chooseExternalProduct(line, product));
  }

  async function importExternalProductForRecovery(product: ExternalProductCandidate): Promise<ProductOption | null> {
    let imported: ProductOption | null = null;
    await runtime.runBusy(async () => {
      imported = await runtime.review.importExternalProductForRecovery(product);
    });
    return imported;
  }

  async function rejectProductIdentity(line: ReceiptLineCandidate): Promise<void> {
    await runtime.runBusy(() => runtime.review.rejectProductIdentity(line));
  }

  async function decideDuplicate(action: "same_purchase" | "distinct_purchase"): Promise<void> {
    await runtime.runBusy(() => runtime.review.decideDuplicate(action));
  }

  async function resumeReview(): Promise<void> {
    await runtime.runBusy(() => runtime.confirmation.resumeReview());
  }

  async function confirmPurchase(): Promise<void> {
    await runtime.runBusy(() => runtime.confirmation.confirmPurchase());
  }

  async function recoverConfirmation(): Promise<void> {
    await runtime.runBusy(() => runtime.confirmation.recoverConfirmation());
  }

  return {
    refreshRecoveryEvidence,
    retryRecoveryPhotoDetection,
    assignRecoveryEvidence,
    rejectRecoveryEvidence,
    savePrintedTotal,
    saveReviewedAmount,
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
