import assert from "node:assert/strict";
import test from "node:test";
import { eur, type ReceiptLineCandidate } from "@groceries/domain";
import type {
  ExternalProductCandidate,
  ProductDetail,
  ProductOption,
  RecoveryCandidate,
  RecoveryPhoto,
  ReviewDraft,
} from "../../../api";
import type { ReceiptReviewControlPressPayload } from "../../../offline/outbox";
import { createReceiptReviewWorkflow, type ReceiptReviewWorkflowRuntime } from "../receiptReviewWorkflow";

function reviewDraft(id = "draft-a", reviewRevision = 2, productMatchRevision = 3): ReviewDraft {
  return {
    id,
    storeName: "Test Market",
    purchasedAt: "2026-11-22T12:00:00.000Z",
    currency: "EUR",
    printedTotal: eur(0),
    parser: { provider: "test", version: "1" },
    status: "review",
    reviewRevision,
    productMatchRevision,
    lines: [],
  };
}

function line(): ReceiptLineCandidate {
  return {
    id: "line-a",
    sequence: 1,
    rawText: "MILK",
    role: "stock",
    paidAmount: eur(199),
    acquisitionQuantity: { value: 1, unit: "piece" },
    productId: "product-old",
  };
}

function productDetail(id = "product-a", name = "Milk"): ProductDetail {
  return {
    product: { id, kind: "packaged", displayName: name },
    publicPrices: [],
    fields: [],
  };
}

function harness(overrides: Partial<ReceiptReviewWorkflowRuntime> = {}) {
  let currentDraft = reviewDraft();
  let active = true;
  const messages: string[] = [];
  const productDetails: Array<ProductDetail | null> = [];
  const matchingLineIds: Array<string | null> = [];
  const productSearches: string[] = [];
  const updatedDrafts: ReviewDraft[] = [];
  const replacedPhotos: Array<{ draftId: string; photos: RecoveryPhoto[] }> = [];
  const reviewCalls: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const lookupCalls: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const recoveryCalls: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const retryActions: Array<Record<string, unknown>> = [];
  const controlPresses: ReceiptReviewControlPressPayload[] = [];
  const runtime: ReceiptReviewWorkflowRuntime = {
    currentSession: () => ({ id: "session-a", server_draft_id: currentDraft.id }),
    currentDraft: () => currentDraft,
    isCurrentDraft: () => active,
    queue: {
      recordReviewControlPress: async (payload) => {
        controlPresses.push(payload);
      },
      recordRetryAction: async (payload) => {
        retryActions.push(payload);
      },
      queueReviewEdit: async (kind, payload) => {
        reviewCalls.push({ kind, payload });
        return reviewDraft(currentDraft.id, currentDraft.reviewRevision + 1, currentDraft.productMatchRevision);
      },
      queueProductLookup: async (kind, payload) => {
        lookupCalls.push({ kind, payload });
        return { draft: reviewDraft(), product: productDetail(), cacheHit: false };
      },
      queueRecoveryEvidenceMutation: async (kind, payload) => {
        recoveryCalls.push({ kind, payload });
        return true;
      },
    },
    fetchProductDetail: async (productId) => productDetail(productId),
    searchExternalProducts: async () => ({ products: [], cacheHit: false }),
    importExternalProduct: async (barcode) => ({ barcode, product: null, cacheHit: false }),
    fetchRecoveryPhotos: async () => [],
    retryRecoveryPhotoDetection: async (draftId, photoId) => ({ id: photoId, clientPhotoId: photoId, detection: { state: "completed" } } as RecoveryPhoto),
    hasRecoveryPhotos: () => false,
    updateActiveDraft: (draft) => {
      currentDraft = draft;
      updatedDrafts.push(draft);
    },
    replaceRecoveryPhotos: (draftId, photos) => replacedPhotos.push({ draftId, photos }),
    setProductDetail: (detail) => productDetails.push(detail),
    setMatchingLineId: (lineId) => matchingLineIds.push(lineId),
    setProductSearch: (query) => productSearches.push(query),
    setMessage: (message) => messages.push(message),
    nextClientId: (prefix) => `${prefix}-id`,
    ...overrides,
  };
  return {
    runtime,
    setActive: (value: boolean) => { active = value; },
    messages,
    productDetails,
    matchingLineIds,
    productSearches,
    updatedDrafts,
    replacedPhotos,
    reviewCalls,
    lookupCalls,
    recoveryCalls,
    retryActions,
    controlPresses,
  };
}

test("review control presses are attributed only to the active receipt draft", async () => {
  const active = harness();
  await createReceiptReviewWorkflow(active.runtime).recordControlPress("save_reviewed_amount");
  assert.deepEqual(active.controlPresses, [{ draftId: "draft-a", action: "save_reviewed_amount" }]);

  const stale = harness({
    currentSession: () => ({ id: "session-a", server_draft_id: "draft-other" }),
  });
  await createReceiptReviewWorkflow(stale.runtime).recordControlPress("save_reviewed_amount");
  assert.deepEqual(stale.controlPresses, []);
});

test("reviewed amount keeps the captured revision guard and updates the active draft", async () => {
  const h = harness();

  await createReceiptReviewWorkflow(h.runtime).saveReviewedAmount(line(), 250, 4);

  assert.deepEqual(h.reviewCalls, [{
    kind: "receipt_line_amount",
    payload: { draftId: "draft-a", lineId: "line-a", paidMinor: 250, textEntryCharacters: 4, reviewRevision: 2 },
  }]);
  assert.equal(h.updatedDrafts.length, 1);
  assert.deepEqual(h.messages, ["Reviewed MILK"]);
});

test("printed total keeps the captured revision guard and updates the active draft", async () => {
  const h = harness();

  await createReceiptReviewWorkflow(h.runtime).savePrintedTotal(500, 4);

  assert.deepEqual(h.reviewCalls, [{
    kind: "receipt_printed_total",
    payload: { draftId: "draft-a", printedTotalMinor: 500, textEntryCharacters: 4, reviewRevision: 2 },
  }]);
  assert.equal(h.updatedDrafts.length, 1);
  assert.deepEqual(h.messages, ["Updated printed receipt total"]);
});

test("purchase date edit queues the current review revision and applies the returned draft", async () => {
  const h = harness();
  await createReceiptReviewWorkflow(h.runtime).savePurchaseDate("2026-12-01T10:00:00.000Z");
  assert.deepEqual(h.reviewCalls, [{
    kind: "receipt_purchase_date",
    payload: { draftId: "draft-a", purchasedAt: "2026-12-01T10:00:00.000Z", reviewRevision: 2 },
  }]);
  assert.equal(h.updatedDrafts.length, 1);
  assert.deepEqual(h.messages, ["Updated purchase date"]);
});

test("late matched-product detail cannot update a receipt after the active draft changes", async () => {
  const h = harness({
    fetchProductDetail: async (productId) => {
      h.setActive(false);
      return productDetail(productId, "Late milk");
    },
  });
  const product: ProductOption = { id: "product-new", displayName: "New milk", kind: "packaged" };

  await createReceiptReviewWorkflow(h.runtime).matchProductIdentity(line(), product);

  assert.equal(h.updatedDrafts.length, 1);
  assert.deepEqual(h.productDetails, []);
  assert.deepEqual(h.matchingLineIds, []);
  assert.deepEqual(h.messages, []);
});

test("barcode lookup applies the replayed draft and exact product result", async () => {
  const h = harness({
    queue: {
      ...harness().runtime.queue,
      queueProductLookup: async (kind, payload) => {
        h.lookupCalls.push({ kind, payload });
        return { draft: reviewDraft("draft-a", 3), product: productDetail("gtin-product", "GTIN Milk"), cacheHit: true };
      },
    },
  });

  await createReceiptReviewWorkflow(h.runtime).lookupProductBarcode(line(), "04252614", "upc_e");

  assert.equal(h.updatedDrafts.length, 1);
  assert.equal(h.productDetails[0]?.product.id, "gtin-product");
  assert.deepEqual(h.matchingLineIds, [null]);
  assert.deepEqual(h.messages, ["Exact GTIN match · GTIN Milk · cached"]);
});

test("external search discards candidates that arrive after a receipt switch", async () => {
  const candidate = { barcode: "4000000000001", displayName: "Candidate" } as ExternalProductCandidate;
  const h = harness({
    searchExternalProducts: async () => {
      h.setActive(false);
      return { products: [candidate], cacheHit: true };
    },
  });

  const result = await createReceiptReviewWorkflow(h.runtime).searchExternalProducts(line(), "milk");

  assert.deepEqual(result, []);
  assert.deepEqual(h.messages, []);
});

test("recovery catalogue import returns a persisted product without changing the receipt line", async () => {
  const candidate = { barcode: "7622300318178", displayName: "Philadelphia So leicht" } as ExternalProductCandidate;
  const imported: ProductOption = {
    id: "gtin:7622300318178",
    kind: "packaged",
    displayName: "Philadelphia So leicht",
    barcode: candidate.barcode,
  };
  const importCalls: string[] = [];
  const h = harness({
    importExternalProduct: async (barcode) => {
      importCalls.push(barcode);
      return { barcode, product: imported, cacheHit: false };
    },
  });

  const result = await createReceiptReviewWorkflow(h.runtime).importExternalProductForRecovery(candidate);

  assert.deepEqual(result, imported);
  assert.deepEqual(importCalls, [candidate.barcode]);
  assert.deepEqual(h.reviewCalls, []);
  assert.deepEqual(h.lookupCalls, []);
  assert.deepEqual(h.recoveryCalls, []);
  assert.deepEqual(h.updatedDrafts, []);
  assert.deepEqual(h.messages, ["Verified catalogue product · Philadelphia So leicht"]);
});

test("recovery catalogue import discards a result after the active receipt changes", async () => {
  const candidate = { barcode: "3153126826003", displayName: "Le Rustique" } as ExternalProductCandidate;
  let h: ReturnType<typeof harness>;
  h = harness({
    importExternalProduct: async (barcode) => {
      h.setActive(false);
      return {
        barcode,
        product: { id: `gtin:${barcode}`, kind: "packaged", displayName: "Le Rustique", barcode },
        cacheHit: true,
      };
    },
  });

  const result = await createReceiptReviewWorkflow(h.runtime).importExternalProductForRecovery(candidate);

  assert.equal(result, null);
  assert.deepEqual(h.messages, []);
  assert.deepEqual(h.updatedDrafts, []);
});

test("rejecting a product refreshes recovery evidence before opening matching for the line", async () => {
  const photos = [{ clientPhotoId: "photo-new" }] as RecoveryPhoto[];
  const h = harness({
    hasRecoveryPhotos: () => true,
    fetchRecoveryPhotos: async () => photos,
  });

  await createReceiptReviewWorkflow(h.runtime).rejectProductIdentity(line());

  assert.equal(h.updatedDrafts.length, 1);
  assert.deepEqual(h.replacedPhotos, [{ draftId: "draft-a", photos }]);
  assert.deepEqual(h.productDetails, [null]);
  assert.deepEqual(h.matchingLineIds, ["line-a"]);
  assert.deepEqual(h.productSearches, [""]);
  assert.deepEqual(h.messages, ["MILK marked as the wrong product"]);
});

test("recovery assignment carries revisions and reports a message for the active draft", async () => {
  const h = harness();
  const photo = { clientPhotoId: "photo-a" } as RecoveryPhoto;
  const candidate = { clientCandidateId: "candidate-a" } as RecoveryCandidate;

  const assigned = await createReceiptReviewWorkflow(h.runtime).assignRecoveryEvidence({
    photo,
    candidate,
    line: line(),
    productId: "product-a",
  });

  assert.equal(assigned, true);
  assert.deepEqual(h.recoveryCalls, [{
    kind: "receipt_recovery_assignment",
    payload: {
      draftId: "draft-a",
      photoId: "photo-a",
      candidateId: "candidate-a",
      assignmentId: "assignment-id",
      lineId: "line-a",
      productId: "product-a",
      reviewRevision: 2,
      productMatchRevision: 3,
    },
  }]);
  assert.deepEqual(h.messages, ["Assigned package evidence to MILK"]);
});

test("generic identity creation clears linked product state and preserves the generic-specific message", async () => {
  const h = harness();

  await createReceiptReviewWorkflow(h.runtime).rememberProductIdentity(line(), "create_generic");

  assert.deepEqual(h.productDetails, [null]);
  assert.deepEqual(h.matchingLineIds, [null]);
  assert.deepEqual(h.messages, ["MILK will be saved as a generic food after purchase confirmation"]);
});

test("duplicate decision is ignored when the receipt becomes stale before the replayed draft is applied", async () => {
  const h = harness({
    queue: {
      ...harness().runtime.queue,
      queueReviewEdit: async () => {
        h.setActive(false);
        return reviewDraft("draft-a", 3);
      },
    },
  });

  await createReceiptReviewWorkflow(h.runtime).decideDuplicate("distinct_purchase");

  assert.deepEqual(h.updatedDrafts, []);
  assert.deepEqual(h.messages, []);
});

test("remembering a product identity keeps both revision guards and clears the selected detail", async () => {
  const h = harness();

  await createReceiptReviewWorkflow(h.runtime).rememberProductIdentity(line(), "create");

  assert.deepEqual(h.reviewCalls, [{
    kind: "receipt_product_resolution",
    payload: {
      draftId: "draft-a",
      lineId: "line-a",
      action: "create",
      reviewRevision: 2,
      productMatchRevision: 3,
    },
  }]);
  assert.equal(h.updatedDrafts.length, 1);
  assert.deepEqual(h.productDetails, [null]);
  assert.deepEqual(h.matchingLineIds, [null]);
  assert.deepEqual(h.messages, ["MILK will be remembered after purchase confirmation"]);
});

test("matching a product updates the active draft before publishing its detail", async () => {
  const h = harness();
  const product: ProductOption = { id: "product-new", displayName: "New milk", kind: "packaged" };

  await createReceiptReviewWorkflow(h.runtime).matchProductIdentity(line(), product);

  assert.deepEqual(h.reviewCalls, [{
    kind: "receipt_product_resolution",
    payload: {
      draftId: "draft-a",
      lineId: "line-a",
      action: "match",
      productId: "product-new",
      reviewRevision: 2,
      productMatchRevision: 3,
    },
  }]);
  assert.equal(h.updatedDrafts.length, 1);
  assert.equal(h.productDetails[0]?.product.id, "product-new");
  assert.deepEqual(h.matchingLineIds, [null]);
  assert.deepEqual(h.productSearches, [""]);
  assert.deepEqual(h.messages, ["Matched MILK to New milk"]);
});

test("choosing an external product keeps the line unresolved until its exact catalogue record is verified", async () => {
  const candidate = { barcode: "4000000000001", displayName: "Catalogue milk" } as ExternalProductCandidate;
  let h: ReturnType<typeof harness>;
  h = harness({
    queue: {
      ...harness().runtime.queue,
      queueProductLookup: async (kind, payload) => {
        h.lookupCalls.push({ kind, payload });
        return { draft: reviewDraft("draft-a", 3), cacheHit: false };
      },
    },
  });

  await createReceiptReviewWorkflow(h.runtime).chooseExternalProduct(line(), candidate);

  assert.deepEqual(h.lookupCalls, [{
    kind: "receipt_external_product_choose",
    payload: {
      draftId: "draft-a",
      lineId: "line-a",
      barcode: "4000000000001",
      reviewRevision: 2,
      productMatchRevision: 3,
    },
  }]);
  assert.equal(h.updatedDrafts.length, 1);
  assert.deepEqual(h.productDetails, [null]);
  assert.deepEqual(h.matchingLineIds, [null]);
  assert.deepEqual(h.messages, [
    "The catalogue record for 4000000000001 could not be verified. The line remains unresolved.",
  ]);
});

test("recovery refresh reports a completed fetch but discards evidence after a receipt switch", async () => {
  const photos = [{ clientPhotoId: "photo-new" }] as RecoveryPhoto[];
  let h: ReturnType<typeof harness>;
  h = harness({
    fetchRecoveryPhotos: async () => {
      h.setActive(false);
      return photos;
    },
  });

  const refreshed = await createReceiptReviewWorkflow(h.runtime).refreshRecoveryEvidence();

  assert.equal(refreshed, true);
  assert.deepEqual(h.replacedPhotos, []);
  assert.deepEqual(h.messages, []);
});

test("in-progress recovery polling refreshes only active evidence without user-action telemetry", async () => {
  const photos = [{ clientPhotoId: "photo-finished", detection: { state: "completed" } }] as RecoveryPhoto[];
  const h = harness({ fetchRecoveryPhotos: async () => photos });

  assert.equal(await createReceiptReviewWorkflow(h.runtime).pollRecoveryEvidence(), true);
  assert.deepEqual(h.replacedPhotos, [{ draftId: "draft-a", photos }]);
  assert.deepEqual(h.controlPresses, []);
  assert.deepEqual(h.messages, []);
});

test("in-progress recovery polling drops a response after the active review changes", async () => {
  const photos = [{ clientPhotoId: "old-photo" }] as RecoveryPhoto[];
  let h: ReturnType<typeof harness>;
  h = harness({
    fetchRecoveryPhotos: async () => {
      h.setActive(false);
      return photos;
    },
  });

  assert.equal(await createReceiptReviewWorkflow(h.runtime).pollRecoveryEvidence(), false);
  assert.deepEqual(h.replacedPhotos, []);
  assert.deepEqual(h.messages, []);
});

test("in-progress recovery polling drops a response after its screen cancels the request", async () => {
  let resolvePhotos!: (photos: RecoveryPhoto[]) => void;
  let receivedSignal: AbortSignal | undefined;
  const pendingPhotos = new Promise<RecoveryPhoto[]>((resolve) => {
    resolvePhotos = resolve;
  });
  const h = harness({
    fetchRecoveryPhotos: async (_draftId, signal) => {
      receivedSignal = signal;
      return pendingPhotos;
    },
  });
  const controller = new AbortController();
  const polling = createReceiptReviewWorkflow(h.runtime).pollRecoveryEvidence(controller.signal);

  assert.equal(receivedSignal, controller.signal);
  controller.abort();
  resolvePhotos([{ clientPhotoId: "late-photo" }] as RecoveryPhoto[]);

  assert.equal(await polling, false);
  assert.deepEqual(h.replacedPhotos, []);
  assert.deepEqual(h.messages, []);
});

test("recovery detection retry refreshes retained evidence without changing receipt lines", async () => {
  const photos: RecoveryPhoto[] = [{
    id: "photo-a",
    clientPhotoId: "photo-a",
    originalName: "photo-a.jpg",
    contentType: "image/jpeg",
    sizeBytes: 100,
    sha256: "sha-photo-a",
    createdByMemberId: "member-a",
    createdAt: "2026-11-28T12:00:00.000Z",
    detection: { state: "completed" },
    candidates: [],
  }];
  const retryCalls: Array<{ draftId: string; photoId: string }> = [];
  const h = harness({
    retryRecoveryPhotoDetection: async (draftId, photoId) => {
      retryCalls.push({ draftId, photoId });
      return photos[0]!;
    },
    fetchRecoveryPhotos: async () => photos,
  });

  const retried = await createReceiptReviewWorkflow(h.runtime).retryRecoveryPhotoDetection({ clientPhotoId: "photo-a" } as RecoveryPhoto);

  assert.equal(retried, true);
  assert.deepEqual(h.retryActions, [{ action: "recovery_photo_detection", draftId: "draft-a", photoId: "photo-a" }]);
  assert.deepEqual(retryCalls, [{ draftId: "draft-a", photoId: "photo-a" }]);
  assert.deepEqual(h.replacedPhotos, [{ draftId: "draft-a", photos }]);
  assert.deepEqual(h.recoveryCalls, []);
  assert.deepEqual(h.messages, ["Package detection retried"]);
});

test("recovery rejection preserves both revision guards and reports the active result", async () => {
  const h = harness();
  const photo = { clientPhotoId: "photo-a" } as RecoveryPhoto;
  const candidate = { clientCandidateId: "candidate-a" } as RecoveryCandidate;

  const rejected = await createReceiptReviewWorkflow(h.runtime).rejectRecoveryEvidence(photo, candidate);

  assert.equal(rejected, true);
  assert.deepEqual(h.recoveryCalls, [{
    kind: "receipt_recovery_rejection",
    payload: {
      draftId: "draft-a",
      photoId: "photo-a",
      candidateId: "candidate-a",
      reviewRevision: 2,
      productMatchRevision: 3,
    },
  }]);
  assert.deepEqual(h.messages, ["Package detection rejected"]);
});

test("a completed recovery assignment retains its success result if the receipt changes before the callback returns", async () => {
  let h: ReturnType<typeof harness>;
  h = harness({
    queue: {
      ...harness().runtime.queue,
      queueRecoveryEvidenceMutation: async (kind, payload) => {
        h.recoveryCalls.push({ kind, payload });
        h.setActive(false);
        return true;
      },
    },
  });

  const assigned = await createReceiptReviewWorkflow(h.runtime).assignRecoveryEvidence({
    photo: { clientPhotoId: "photo-a" } as RecoveryPhoto,
    candidate: { clientCandidateId: "candidate-a" } as RecoveryCandidate,
    line: line(),
    productId: "product-a",
  });

  assert.equal(assigned, true);
  assert.deepEqual(h.messages, []);
});

test("receipt review actions do not enqueue when the active session is not bound to the draft", async () => {
  const h = harness({
    currentSession: () => ({ id: "session-a", server_draft_id: null }),
  });

  await createReceiptReviewWorkflow(h.runtime).saveReviewedAmount(line(), 250, 4);

  assert.deepEqual(h.reviewCalls, []);
  assert.deepEqual(h.messages, []);
});

test("duplicate decisions preserve the review revision and update the active draft", async () => {
  const h = harness();

  await createReceiptReviewWorkflow(h.runtime).decideDuplicate("same_purchase");

  assert.deepEqual(h.reviewCalls, [{
    kind: "receipt_duplicate_review",
    payload: {
      draftId: "draft-a",
      action: "same_purchase",
      reviewRevision: 2,
    },
  }]);
  assert.equal(h.updatedDrafts.length, 1);
  assert.deepEqual(h.messages, ["Marked as the same purchase"]);
});

test("quantity correction rejects a stale editor revision before queueing", async () => {
  const h = harness();
  const workflow = createReceiptReviewWorkflow(h.runtime);
  const correction = { acquisitionQuantity: { value: 2, unit: "piece" as const }, packageQuantity: { value: 500, unit: "g" as const } };
  await assert.rejects(workflow.saveReviewedQuantity(line(), correction, 1), /Receipt changed while editing/);
  assert.equal(h.reviewCalls.length, 0);
  await workflow.saveReviewedQuantity(line(), correction, 2);
  assert.deepEqual(h.reviewCalls, [{
    kind: "receipt_line_quantity",
    payload: { draftId: "draft-a", lineId: "line-a", ...correction, reviewRevision: 2 },
  }]);
  assert.equal(h.updatedDrafts.length, 1);
  assert.deepEqual(h.messages, ["Corrected quantity for MILK"]);
});

test("the pending amount edit keeps the explicit deposit decision and revision", async () => {
  const h = harness();
  await createReceiptReviewWorkflow(h.runtime).saveReviewedAmount({ ...line(), role: "other" }, 50, 0, "deposit");
  assert.deepEqual(h.reviewCalls, [{
    kind: "receipt_line_amount",
    payload: { draftId: "draft-a", lineId: "line-a", paidMinor: 50, textEntryCharacters: 0,
      reviewRevision: 2, reviewedRole: "deposit" },
  }]);
});

test("one-item review queues a single revision-bound command and preserves the verified price", async () => {
  const h = harness();
  const workflow = createReceiptReviewWorkflow(h.runtime);
  const correction = { acquisitionQuantity: { value: 1, unit: "piece" as const }, packageQuantity: null, verifiedPaidMinor: 169 };
  await assert.rejects(workflow.saveReviewedQuantity(line(), correction, 1), /Receipt changed while editing/);
  await workflow.saveReviewedQuantity(line(), correction, 2);
  assert.deepEqual(h.reviewCalls, [{
    kind: "receipt_line_quantity",
    payload: { draftId: "draft-a", lineId: "line-a", ...correction, reviewRevision: 2 },
  }]);
  assert.deepEqual(h.messages, ["Reviewed one item and amount for MILK"]);
});

test("price checks require the same active draft and revision before queueing", async () => {
  const h = harness();
  const workflow = createReceiptReviewWorkflow(h.runtime);
  const command = { draftId: "draft-a", reviewRevision: 2, role: "stock" as const, paidMinor: 100, lineIds: ["one", "three"] };
  await assert.rejects(workflow.verifyPrices({ ...command, draftId: "other" }), /Receipt changed/);
  await assert.rejects(workflow.verifyPrices({ ...command, reviewRevision: 1 }), /Receipt changed/);
  assert.deepEqual(h.reviewCalls, []);
  await workflow.verifyPrices(command);
  assert.deepEqual(h.reviewCalls, [{ kind: "receipt_price_check", payload: command }]);
  assert.equal(h.updatedDrafts[0]?.reviewRevision, 3);
});

test("a retailer-local scan leaves manual review available without queuing a lookup", async () => {
  const h = harness();
  await assert.rejects(createReceiptReviewWorkflow(h.runtime).lookupProductBarcode(line(), "22160195"), /retailer-local/);
  assert.deepEqual(h.lookupCalls, []);
  assert.deepEqual(h.updatedDrafts, []);
  assert.deepEqual(h.matchingLineIds, []);
});
