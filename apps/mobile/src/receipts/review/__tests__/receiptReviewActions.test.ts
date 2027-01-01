import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptLineCandidate } from "@groceries/domain";
import type { ExternalProductCandidate, ProductOption, RecoveryCandidate, RecoveryPhoto } from "../../../api";
import { createReceiptReviewActions, type ReceiptReviewActionsRuntime } from "../receiptReviewActions";

const line = { id: "line-1", rawText: "Milk" } as ReceiptLineCandidate;
const product: ProductOption = { id: "product-1", kind: "packaged", displayName: "Milk 1L" };
const external: ExternalProductCandidate = { barcode: "400000000001", displayName: "External Milk" };
const photo = { clientPhotoId: "photo-1" } as RecoveryPhoto;
const candidate = { clientCandidateId: "candidate-1" } as RecoveryCandidate;

function runtime(overrides: Partial<ReceiptReviewActionsRuntime> = {}) {
  const calls: string[] = [];
  const base: ReceiptReviewActionsRuntime = {
    runBusy: async (work) => {
      calls.push("busy");
      await work();
      return true;
    },
    review: {
      recordControlPress: async () => undefined,
      refreshRecoveryEvidence: async () => {
        calls.push("refresh-recovery");
        return true;
      },
      pollRecoveryEvidence: async () => {
        calls.push("poll-recovery");
        return true;
      },
      retryRecoveryPhotoDetection: async () => {
        calls.push("retry-recovery-detection");
        return true;
      },
      assignRecoveryEvidence: async (args) => {
        calls.push(`assign:${args.productId}`);
        return true;
      },
      rejectRecoveryEvidence: async () => {
        calls.push("reject-recovery");
        return true;
      },
      savePrintedTotal: async (printedTotalMinor, textEntryCharacters) => {
        calls.push(`printed-total:${printedTotalMinor}:${textEntryCharacters}`);
      },
      savePurchaseDate: async (purchasedAt) => {
        calls.push(`purchase-date:${purchasedAt}`);
      },
      verifyPrices: async () => undefined,
      saveReviewedAmount: async (_, paidMinor, textEntryCharacters) => {
        calls.push(`amount:${paidMinor}:${textEntryCharacters}`);
      },
      saveReviewedQuantity: async (_, correction, revision) => {
        calls.push(`quantity:${correction.acquisitionQuantity.value}:${revision}`);
      },
      rememberProductIdentity: async (_, action) => {
        calls.push(`remember:${action}`);
      },
      matchProductIdentity: async (_, selected) => {
        calls.push(`match:${selected.id}`);
      },
      lookupProductBarcode: async (_, barcode, barcodeType) => {
        calls.push(`barcode:${barcode}:${barcodeType ?? "default"}`);
      },
      searchExternalProducts: async (_, query) => {
        calls.push(`search:${query}`);
        return [external];
      },
      chooseExternalProduct: async (_, selected) => {
        calls.push(`external:${selected.barcode}`);
      },
      importExternalProductForRecovery: async (selected) => {
        calls.push(`import-external:${selected.barcode}`);
        return product;
      },
      rejectProductIdentity: async () => {
        calls.push("reject-product");
      },
      decideDuplicate: async (action) => {
        calls.push(`duplicate:${action}`);
      },
    },
    confirmation: {
      resumeReview: async () => {
        calls.push("resume");
      },
      confirmPurchase: async () => {
        calls.push("confirm");
      },
      recoverConfirmation: async () => {
        calls.push("recover-confirmation");
      },
    },
  };
  return { calls, runtime: { ...base, ...overrides } };
}

test("review edit actions preserve the shared busy wrapper and identity modes", async () => {
  const state = runtime();
  const actions = createReceiptReviewActions(state.runtime);

  await actions.savePrintedTotal(500, 4);
  await actions.savePurchaseDate("2026-12-01T10:00:00.000Z");
  await actions.saveReviewedAmount(line, 249, 4);
  assert.equal(await actions.saveReviewedQuantity(line, { acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: null }, 3), true);
  await actions.rememberProductIdentity(line);
  await actions.rememberGenericProductIdentity(line);
  await actions.matchProductIdentity(line, product);
  await actions.lookupProductBarcode(line, "01234565", "upc_e");
  await actions.chooseExternalProduct(line, external);
  await actions.rejectProductIdentity(line);
  await actions.decideDuplicate("distinct_purchase");

  assert.deepEqual(state.calls, [
    "busy", "printed-total:500:4",
    "busy", "purchase-date:2026-12-01T10:00:00.000Z",
    "busy", "amount:249:4",
    "busy", "quantity:2:3",
    "busy", "remember:create",
    "busy", "remember:create_generic",
    "busy", "match:product-1",
    "busy", "barcode:01234565:upc_e",
    "busy", "external:400000000001",
    "busy", "reject-product",
    "busy", "duplicate:distinct_purchase",
  ]);
});

test("cached receipt reviews block all review mutations and allow an authoritative refresh", async () => {
  const state = runtime({ isCachedReview: () => true });
  state.runtime.review.recordControlPress = async () => { state.calls.push("control-press"); };
  const actions = createReceiptReviewActions(state.runtime);

  await actions.savePrintedTotal(500, 4);
  await actions.savePurchaseDate("2026-12-01T10:00:00.000Z");
  await actions.saveReviewedAmount(line, 249, 4);
  assert.equal(await actions.saveReviewedQuantity(line, { acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: null }, 3), false);
  await actions.rememberProductIdentity(line);
  await actions.rememberGenericProductIdentity(line);
  await actions.matchProductIdentity(line, product);
  await actions.rejectProductIdentity(line);
  await actions.decideDuplicate("distinct_purchase");
  assert.equal(await actions.refreshRecoveryEvidence(), false);
  assert.equal(await actions.pollRecoveryEvidence(), false);
  assert.equal(await actions.retryRecoveryPhotoDetection(photo), false);
  assert.equal(await actions.assignRecoveryEvidence({ photo, candidate, line, productId: product.id }), false);
  assert.equal(await actions.rejectRecoveryEvidence(photo, candidate), false);
  assert.equal(await actions.importExternalProductForRecovery(external), null);
  assert.deepEqual(await actions.searchExternalProducts(line, "milk"), []);
  await actions.chooseExternalProduct(line, external);
  await actions.lookupProductBarcode(line, "01234565");
  await actions.confirmPurchase();
  await actions.recoverConfirmation();
  assert.deepEqual(state.calls, []);

  await actions.resumeReview();
  assert.deepEqual(state.calls, ["busy", "resume"]);
});

test("recovery evidence actions preserve completion and mutation outcomes", async () => {
  const state = runtime();
  const actions = createReceiptReviewActions(state.runtime);

  assert.equal(await actions.refreshRecoveryEvidence(), true);
  assert.equal(await actions.retryRecoveryPhotoDetection(photo), true);
  assert.deepEqual(await actions.importExternalProductForRecovery(external), product);
  assert.equal(await actions.assignRecoveryEvidence({ photo, candidate, line, productId: product.id }), true);
  assert.equal(await actions.rejectRecoveryEvidence(photo, candidate), true);
  assert.deepEqual(state.calls, [
    "busy", "refresh-recovery",
    "busy", "retry-recovery-detection",
    "busy", "import-external:400000000001",
    "busy", "assign:product-1",
    "busy", "reject-recovery",
  ]);
});

test("background recovery polling avoids busy UI and action telemetry, and tolerates request failure", async () => {
  const state = runtime();
  const actions = createReceiptReviewActions(state.runtime);
  assert.equal(await actions.pollRecoveryEvidence(), true);
  assert.deepEqual(state.calls, ["poll-recovery"]);

  state.runtime.review.pollRecoveryEvidence = async () => { throw new Error("offline"); };
  assert.equal(await actions.pollRecoveryEvidence(), false);
  assert.deepEqual(state.calls, ["poll-recovery"]);
});

test("recovery mutation actions return false when the workflow declines the mutation", async () => {
  const state = runtime();
  state.runtime.review = {
    ...state.runtime.review,
    assignRecoveryEvidence: async () => false,
    rejectRecoveryEvidence: async () => false,
  };
  const actions = createReceiptReviewActions(state.runtime);

  assert.equal(await actions.assignRecoveryEvidence({ photo, candidate, line, productId: product.id }), false);
  assert.equal(await actions.rejectRecoveryEvidence(photo, candidate), false);
});

test("recovery mutation actions return false when the busy wrapper reports failure", async () => {
  const state = runtime({ runBusy: async () => false });
  const actions = createReceiptReviewActions(state.runtime);

  assert.equal(await actions.assignRecoveryEvidence({ photo, candidate, line, productId: product.id }), false);
  assert.equal(await actions.rejectRecoveryEvidence(photo, candidate), false);
  assert.deepEqual(state.calls, []);
});

test("external search returns the workflow result and preserves the empty fallback when work does not run", async () => {
  const selected = runtime();
  assert.deepEqual(await createReceiptReviewActions(selected.runtime).searchExternalProducts(line, "milk"), [external]);
  assert.deepEqual(selected.calls, ["busy", "search:milk"]);

  const failed = runtime({ runBusy: async () => false });
  assert.deepEqual(await createReceiptReviewActions(failed.runtime).searchExternalProducts(line, "milk"), []);
});

test("confirmation actions use the same busy contract", async () => {
  const state = runtime();
  const actions = createReceiptReviewActions(state.runtime);

  await actions.resumeReview();
  await actions.confirmPurchase();
  await actions.recoverConfirmation();

  assert.deepEqual(state.calls, [
    "busy", "resume",
    "busy", "confirm",
    "busy", "recover-confirmation",
  ]);
});

test("bounded review controls record presses while scanner lookup and Kitchen resume stay outside the metric", async () => {
  const state = runtime();
  const presses: string[] = [];
  state.runtime.review = {
    ...state.runtime.review,
    recordControlPress: async (action) => {
      presses.push(action);
    },
  };
  const actions = createReceiptReviewActions(state.runtime);

  await actions.savePrintedTotal(500, 4);
  await actions.retryRecoveryPhotoDetection(photo);
  await actions.lookupProductBarcode(line, "01234565", "upc_e");
  await actions.decideDuplicate("same_purchase");
  await actions.resumeReview();
  await actions.confirmPurchase();

  assert.deepEqual(presses, [
    "save_printed_total",
    "retry_recovery_photo_detection",
    "decide_duplicate",
    "confirm_purchase",
  ]);
});
