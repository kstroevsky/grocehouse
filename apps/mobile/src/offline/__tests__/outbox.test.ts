import assert from "node:assert/strict";
import test from "node:test";
import {
  assertOperationPayloadCompatible,
  canonicalPayloadJson,
  confirmationSessionTransition,
  dispatchOutboxOperation,
  isPermanentReplayFailure,
  payloadDigest,
  projectPendingStocktakeMutations,
  recoveredOutboxState,
  recoveryPhotoUploadPayload,
  replayablePendingPrefix,
  replayOutboxRowsInOrder,
  replayFailureState,
  serializeOutboxPayload,
  type OutboxRecord,
  type ReplayTransport,
} from "../outbox";

function row(overrides: Partial<OutboxRecord> = {}): OutboxRecord {
  const payload = serializeOutboxPayload({
    sessionId: "intake-1",
    draftId: "draft-1",
    reviewRevision: 3,
    productMatchRevision: 4,
    lineIds: ["line-1"],
  });
  return {
    operation_id: "confirm-operation-1",
    kind: "confirm_purchase",
    payload_json: payload.payloadJson,
    payload_hash: payload.payloadHash,
    event_at: "2026-11-20T12:34:56.000Z",
    state: "pending",
    attempts: 0,
    last_error: null,
    ...overrides,
  };
}

const unexpectedFreshnessTransport = {
  createReceiptDraft: async () => { throw new Error("unexpected receipt draft creation"); },
  createManualReceiptDraft: async () => { throw new Error("unexpected manual draft creation"); },
  recoverFailedReceiptIntake: async () => { throw new Error("unexpected manual recovery"); },
  resolveDuplicateReview: async () => { throw new Error("unexpected duplicate review"); },
  updateDraftPrintedTotal: async () => { throw new Error("unexpected printed total edit"); },
  updateDraftPurchaseDate: async () => { throw new Error("unexpected purchase date edit"); },
  verifyReceiptPrices: async () => { throw new Error("unexpected receipt price checks"); },
  updateDraftLineAmount: async () => { throw new Error("unexpected receipt amount edit"); },
  updateDraftLineQuantity: async () => { throw new Error("unexpected receipt quantity edit"); },
  resolveDraftLineProduct: async () => { throw new Error("unexpected product resolution"); },
  lookupDraftLineBarcode: async () => { throw new Error("unexpected barcode lookup"); },
  chooseDraftLineSearchProduct: async () => { throw new Error("unexpected catalogue selection"); },
  uploadRecoveryPhoto: async () => { throw new Error("unexpected recovery photo upload"); },
  assignRecoveryCandidate: async () => { throw new Error("unexpected recovery assignment"); },
  rejectRecoveryCandidate: async () => { throw new Error("unexpected recovery rejection"); },
  recordReceiptRetryAction: async () => { throw new Error("unexpected receipt retry telemetry"); },
  recordReceiptReviewControlPress: async () => { throw new Error("unexpected receipt review control telemetry"); },
  createStocktake: async () => { throw new Error("unexpected stocktake create"); },
  applyStocktake: async () => { throw new Error("unexpected stocktake apply"); },
  cancelStocktake: async () => { throw new Error("unexpected stocktake cancel"); },
  updateStocktakeItem: async () => { throw new Error("unexpected stocktake item update"); },
  openLot: async () => { throw new Error("unexpected open lot"); },
  recordPrintedExpiry: async () => { throw new Error("unexpected printed expiry"); },
  recordFreshnessAssessment: async () => { throw new Error("unexpected freshness assessment"); },
} satisfies Pick<ReplayTransport,
  "createReceiptDraft" | "createManualReceiptDraft" | "recoverFailedReceiptIntake" | "resolveDuplicateReview" | "updateDraftPrintedTotal" | "updateDraftPurchaseDate" | "verifyReceiptPrices" | "updateDraftLineAmount" | "updateDraftLineQuantity"
  | "resolveDraftLineProduct"
  | "lookupDraftLineBarcode" | "chooseDraftLineSearchProduct" | "uploadRecoveryPhoto"
  | "assignRecoveryCandidate" | "rejectRecoveryCandidate" | "recordReceiptRetryAction" | "recordReceiptReviewControlPress"
  | "createStocktake" | "applyStocktake" | "cancelStocktake" | "updateStocktakeItem"
  | "openLot" | "recordPrintedExpiry" | "recordFreshnessAssessment"
>;

test("receipt retry telemetry replay preserves one durable user-action identity", async () => {
  const payload = serializeOutboxPayload({
    action: "recovery_photo_detection",
    draftId: "draft-a",
    photoId: "photo-a",
  });
  const persisted = row({
    operation_id: "receipt-retry:operation-a",
    kind: "receipt_retry_action",
    payload_json: payload.payloadJson,
    payload_hash: payload.payloadHash,
    event_at: "2026-12-02T09:00:00.000Z",
  });
  const calls: unknown[] = [];
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    recordReceiptRetryAction: async (args) => {
      calls.push(args);
      return { recorded: true };
    },
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
  };

  const dispatched = await dispatchOutboxOperation(persisted, transport);

  assert.equal(dispatched.kind, "receipt_retry_action");
  assert.deepEqual(calls, [{
    action: "recovery_photo_detection",
    draftId: "draft-a",
    photoId: "photo-a",
    operationId: "receipt-retry:operation-a",
    eventAt: "2026-12-02T09:00:00.000Z",
  }]);
});

test("receipt review control telemetry replay preserves one durable press identity", async () => {
  const payload = serializeOutboxPayload({
    draftId: "draft-a",
    action: "save_printed_total",
  });
  const persisted = row({
    operation_id: "receipt-review-control:operation-a",
    kind: "receipt_review_control_press",
    payload_json: payload.payloadJson,
    payload_hash: payload.payloadHash,
    event_at: "2026-12-02T09:05:00.000Z",
  });
  const calls: unknown[] = [];
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    recordReceiptReviewControlPress: async (args) => {
      calls.push(args);
      return { recorded: true };
    },
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
  };

  const dispatched = await dispatchOutboxOperation(persisted, transport);

  assert.equal(dispatched.kind, "receipt_review_control_press");
  assert.deepEqual(calls, [{
    draftId: "draft-a",
    action: "save_printed_total",
    operationId: "receipt-review-control:operation-a",
    eventAt: "2026-12-02T09:05:00.000Z",
  }]);
});

test("canonical payload and digest are stable across object key order", () => {
  const a = canonicalPayloadJson({ z: 2, nested: { b: 2, a: 1 }, a: 1 });
  const b = canonicalPayloadJson({ a: 1, nested: { a: 1, b: 2 }, z: 2 });
  assert.equal(a, b);
  assert.equal(payloadDigest(a), payloadDigest(b));
});

test("replayable pending rows stop at the first unresolved queue barrier", () => {
  const rows = [
    row({ operation_id: "one" }),
    row({ operation_id: "two", state: "failed", last_error: "stale conflict" }),
    row({ operation_id: "three" }),
  ];
  assert.deepEqual(replayablePendingPrefix(rows).map((item) => item.operation_id), ["one"]);

  rows[1] = row({ operation_id: "two", state: "sending" });
  assert.deepEqual(replayablePendingPrefix(rows).map((item) => item.operation_id), ["one"]);
});

test("confirmation replay preserves operation id, event time, revisions and subset", async () => {
  let observed: unknown;
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    confirmPurchase: async (args) => {
      observed = args;
      return { confirmation: { fullyConfirmed: false } };
    },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    ...unexpectedFreshnessTransport,
  };

  const result = await dispatchOutboxOperation(row(), transport);
  assert.equal(result.kind, "confirm_purchase");
  assert.deepEqual(observed, {
    sessionId: "intake-1",
    draftId: "draft-1",
    reviewRevision: 3,
    productMatchRevision: 4,
    lineIds: ["line-1"],
    operationId: "confirm-operation-1",
    eventAt: "2026-11-20T12:34:56.000Z",
  });
});

test("historical confirmation payload without current review context becomes explicit recovery failure", async () => {
  const payload = serializeOutboxPayload({ draftId: "draft:legacy" });
  const persisted = row({
    operation_id: "operation-legacy",
    payload_json: payload.payloadJson,
    payload_hash: payload.payloadHash,
    event_at: "2026-11-20T10:00:00.000Z",
    attempts: 3,
  });
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    confirmPurchase: async () => { throw new Error("transport should not be called"); },
    stockAction: async () => { throw new Error("transport should not be called"); },
    correctStock: async () => { throw new Error("transport should not be called"); },
    undoMovement: async () => { throw new Error("transport should not be called"); },
    ...unexpectedFreshnessTransport,
  };

  let failure: unknown;
  try {
    await dispatchOutboxOperation(persisted, transport);
  } catch (reason) {
    failure = reason;
  }

  assert.ok(failure instanceof Error);
  assert.match(failure.message, /Outbox operation operation-legacy/);
  assert.equal(replayFailureState(failure), "failed");
});

test("stock movement evidence survives replay after a lost response and rejects corrupted metadata", async () => {
  const commands: unknown[] = [];
  let first = true;
  const transport = {
    stockAction: async (args: unknown) => {
      commands.push(args);
      if (first) { first = false; throw new Error("response lost after commit"); }
      return { applied: true };
    },
  } as ReplayTransport;
  const payload = serializeOutboxPayload({
    lotId: "lot-1", kind: "consume", expectedRemaining: 2, quantity: 0.5, unit: "piece",
    reason: "cooking", approximate: true,
  });
  const pending = row({ operation_id: "movement-reason-operation-1", kind: "consume",
    payload_json: payload.payloadJson, payload_hash: payload.payloadHash });
  await assert.rejects(() => dispatchOutboxOperation(pending, transport), /response lost after commit/);
  const replayed = await dispatchOutboxOperation({ ...pending, state: "pending", attempts: 1 }, transport);
  assert.equal(replayed.kind, "stock_action");
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[0], commands[1]);
  assert.deepEqual(commands[0], {
    lotId: "lot-1", kind: "consume", expectedRemaining: 2, quantity: 0.5, unit: "piece",
    reason: "cooking", approximate: true,
    operationId: "movement-reason-operation-1", eventAt: pending.event_at,
  });
  for (const bad of [{ reason: "spoilage", approximate: true }, { reason: "cooking", approximate: "true" }]) {
    const invalid = serializeOutboxPayload({
      lotId: "lot-1", kind: "consume", quantity: 0.5, unit: "piece", ...bad,
    });
    await assert.rejects(() => dispatchOutboxOperation({ ...pending,
      payload_json: invalid.payloadJson, payload_hash: invalid.payloadHash,
    }, transport), /invalid movement evidence/);
  }
  assert.equal(commands.length, 2);
});

test("lot relocation retries the exact operation after response loss and rejects malformed destinations", async () => {
  const received: unknown[] = [];
  let first = true;
  const transport = {
    relocateLot: async (args: unknown) => {
      received.push(args);
      if (first) { first = false; throw new Error("response lost"); }
      return { result: { movementId: "transfer-1" }, pantry: [] };
    },
  } as ReplayTransport;
  function record(payload: Record<string, unknown>) {
    const serialized = serializeOutboxPayload(payload);
    return row({ operation_id: "relocate-replay-01", kind: "relocate_lot",
      payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash });
  }
  const pending = record({ lotId: "lot-1", expectedRemaining: 3, expectedLocation: null, location: "freezer" });
  await assert.rejects(() => dispatchOutboxOperation(pending, transport), /response lost/);
  const retry = await dispatchOutboxOperation({ ...pending, attempts: 1 }, transport);
  assert.equal(retry.kind, "lot_relocation");
  assert.deepEqual(received, Array(2).fill({
    lotId: "lot-1", expectedRemaining: 3, expectedLocation: null, location: "freezer",
    operationId: "relocate-replay-01", eventAt: pending.event_at,
  }));
  for (const payload of [
    { lotId: "lot-1", expectedRemaining: 3, expectedLocation: null, location: "" },
    { lotId: "lot-1", expectedRemaining: 3, expectedLocation: null, location: 4 },
    { lotId: "lot-1", expectedRemaining: 3, location: "freezer" },
  ]) {
    await assert.rejects(() => dispatchOutboxOperation(record(payload), transport), /invalid lot relocation/);
  }
  assert.equal(received.length, 2);
});

test("lost confirmation response can be replayed after restart with the same operation identity", async () => {
  const calls: Array<{ operationId: string; eventAt: string; lineIds: string[] }> = [];
  let committed: unknown;
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    confirmPurchase: async (args) => {
      calls.push({ operationId: args.operationId, eventAt: args.eventAt, lineIds: args.lineIds });
      if (!committed) {
        committed = { confirmation: { fullyConfirmed: false, purchaseId: "purchase-1" } };
        throw new Error("response lost after commit");
      }
      return committed;
    },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    ...unexpectedFreshnessTransport,
  };

  const persisted = row();
  await assert.rejects(() => dispatchOutboxOperation(persisted, transport), /response lost after commit/);
  const replayed = await dispatchOutboxOperation({ ...persisted, state: "pending", attempts: 1 }, transport);

  assert.equal(replayed.kind, "confirm_purchase");
  assert.deepEqual(calls, [
    { operationId: "confirm-operation-1", eventAt: "2026-11-20T12:34:56.000Z", lineIds: ["line-1"] },
    { operationId: "confirm-operation-1", eventAt: "2026-11-20T12:34:56.000Z", lineIds: ["line-1"] },
  ]);
  assert.equal(confirmationSessionTransition(replayed.result), "renew");
});

test("receipt draft creation survives restart metadata and lost-response replay", async () => {
  const payload = serializeOutboxPayload({
    sessionId: "intake-image-1",
    uri: "file:///app/documents/receipt-sources/receipt-image-1.jpg",
    originalName: "purchase.jpg",
  });
  const persisted = row({
    operation_id: "receipt-draft:intake-image-1",
    kind: "receipt_draft_create",
    payload_json: payload.payloadJson,
    payload_hash: payload.payloadHash,
    event_at: "2026-11-21T15:20:00.000Z",
  });
  const observed: unknown[] = [];
  let committed: unknown;
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    createReceiptDraft: async (args) => {
      observed.push(args);
      if (!committed) {
        committed = { id: "draft-image-1" };
        throw new Error("response lost after commit");
      }
      return committed;
    },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
  };

  await assert.rejects(() => dispatchOutboxOperation(persisted, transport), /response lost after commit/);
  const replayed = await dispatchOutboxOperation({ ...persisted, state: "pending", attempts: 1 }, transport);

  assert.equal(replayed.kind, "receipt_draft_create");
  assert.deepEqual(observed, [
    {
      sessionId: "intake-image-1",
      uri: "file:///app/documents/receipt-sources/receipt-image-1.jpg",
      originalName: "purchase.jpg",
      operationId: "receipt-draft:intake-image-1",
      eventAt: "2026-11-21T15:20:00.000Z",
      attempts: 0,
    },
    {
      sessionId: "intake-image-1",
      uri: "file:///app/documents/receipt-sources/receipt-image-1.jpg",
      originalName: "purchase.jpg",
      operationId: "receipt-draft:intake-image-1",
      eventAt: "2026-11-21T15:20:00.000Z",
      attempts: 1,
    },
  ]);
});

test("receipt barcode and catalogue selection replay preserve revision guards and operation identity", async () => {
  const barcodePayload = serializeOutboxPayload({
    draftId: "draft-barcode-1",
    lineId: "line-barcode-1",
    barcode: "04252614",
    barcodeType: "upc_e",
    reviewRevision: 7,
    productMatchRevision: 3,
  });
  const cataloguePayload = serializeOutboxPayload({
    draftId: "draft-search-1",
    lineId: "line-search-1",
    barcode: "8711327624511",
    reviewRevision: 9,
    productMatchRevision: 5,
  });
  const barcodeRow = row({
    operation_id: "receipt-barcode-lookup-1",
    kind: "receipt_barcode_lookup",
    payload_json: barcodePayload.payloadJson,
    payload_hash: barcodePayload.payloadHash,
    event_at: "2026-11-21T16:10:00.000Z",
  });
  const catalogueRow = row({
    operation_id: "receipt-catalogue-choose-1",
    kind: "receipt_external_product_choose",
    payload_json: cataloguePayload.payloadJson,
    payload_hash: cataloguePayload.payloadHash,
    event_at: "2026-11-21T16:11:00.000Z",
  });
  const observedBarcode: unknown[] = [];
  const observedCatalogue: unknown[] = [];
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    lookupDraftLineBarcode: async (args) => {
      observedBarcode.push(args);
      return { draft: { id: args.draftId }, cacheHit: false };
    },
    chooseDraftLineSearchProduct: async (args) => {
      observedCatalogue.push(args);
      return { draft: { id: args.draftId }, cacheHit: true };
    },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
  };

  await dispatchOutboxOperation(barcodeRow, transport);
  await dispatchOutboxOperation({ ...barcodeRow, attempts: 1 }, transport);
  await dispatchOutboxOperation(catalogueRow, transport);
  await dispatchOutboxOperation({ ...catalogueRow, attempts: 1 }, transport);

  assert.deepEqual(observedBarcode, [
    {
      draftId: "draft-barcode-1",
      lineId: "line-barcode-1",
      barcode: "04252614",
      barcodeType: "upc_e",
      reviewRevision: 7,
      productMatchRevision: 3,
      operationId: "receipt-barcode-lookup-1",
      eventAt: "2026-11-21T16:10:00.000Z",
    },
    {
      draftId: "draft-barcode-1",
      lineId: "line-barcode-1",
      barcode: "04252614",
      barcodeType: "upc_e",
      reviewRevision: 7,
      productMatchRevision: 3,
      operationId: "receipt-barcode-lookup-1",
      eventAt: "2026-11-21T16:10:00.000Z",
    },
  ]);
  assert.deepEqual(observedCatalogue, [
    {
      draftId: "draft-search-1",
      lineId: "line-search-1",
      barcode: "8711327624511",
      reviewRevision: 9,
      productMatchRevision: 5,
      operationId: "receipt-catalogue-choose-1",
      eventAt: "2026-11-21T16:11:00.000Z",
    },
    {
      draftId: "draft-search-1",
      lineId: "line-search-1",
      barcode: "8711327624511",
      reviewRevision: 9,
      productMatchRevision: 5,
      operationId: "receipt-catalogue-choose-1",
      eventAt: "2026-11-21T16:11:00.000Z",
    },
  ]);
});

test("recovery photo upload survives restart metadata and lost-response replay", async () => {
  const payload = serializeOutboxPayload({
    draftId: "draft-recovery-1",
    photoId: "photo-recovery-1",
    uri: "file:///app/documents/receipt-recovery-media/photo-recovery-1.jpg",
    originalName: "packages.jpg",
  });
  const persisted = row({
    operation_id: "recovery-photo-photo-recovery-1",
    kind: "receipt_recovery_photo_upload",
    payload_json: payload.payloadJson,
    payload_hash: payload.payloadHash,
    event_at: "2026-11-21T10:11:12.000Z",
  });
  const observed: unknown[] = [];
  let committed: unknown;
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    uploadRecoveryPhoto: async (args) => {
      observed.push(args);
      if (!committed) {
        committed = { clientPhotoId: args.photoId, originalName: args.originalName };
        throw new Error("response lost after commit");
      }
      return committed;
    },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
  };

  assert.deepEqual(recoveryPhotoUploadPayload(persisted), {
    draftId: "draft-recovery-1",
    photoId: "photo-recovery-1",
    uri: "file:///app/documents/receipt-recovery-media/photo-recovery-1.jpg",
    originalName: "packages.jpg",
  });
  await assert.rejects(() => dispatchOutboxOperation(persisted, transport), /response lost after commit/);
  const replayed = await dispatchOutboxOperation({ ...persisted, state: "pending", attempts: 1 }, transport);

  assert.equal(replayed.kind, "receipt_recovery_photo_upload");
  assert.deepEqual(observed, [
    {
      draftId: "draft-recovery-1",
      photoId: "photo-recovery-1",
      uri: "file:///app/documents/receipt-recovery-media/photo-recovery-1.jpg",
      originalName: "packages.jpg",
      operationId: "recovery-photo-photo-recovery-1",
      eventAt: "2026-11-21T10:11:12.000Z",
    },
    {
      draftId: "draft-recovery-1",
      photoId: "photo-recovery-1",
      uri: "file:///app/documents/receipt-recovery-media/photo-recovery-1.jpg",
      originalName: "packages.jpg",
      operationId: "recovery-photo-photo-recovery-1",
      eventAt: "2026-11-21T10:11:12.000Z",
    },
  ]);
});

test("recovery photo operation identity rejects changed durable media metadata", () => {
  const original = serializeOutboxPayload({
    draftId: "draft-recovery-1",
    photoId: "photo-recovery-1",
    uri: "file:///app/documents/receipt-recovery-media/photo-recovery-1.jpg",
    originalName: "packages.jpg",
  });
  const changed = serializeOutboxPayload({
    draftId: "draft-recovery-1",
    photoId: "photo-recovery-1",
    uri: "file:///app/documents/receipt-recovery-media/photo-recovery-1-changed.jpg",
    originalName: "packages.jpg",
  });

  assert.throws(
    () => assertOperationPayloadCompatible(
      {
        operation_id: "recovery-photo-photo-recovery-1",
        kind: "receipt_recovery_photo_upload",
        payload_json: original.payloadJson,
      },
      "receipt_recovery_photo_upload",
      changed.payloadJson,
    ),
    /different payload/,
  );
});

test("recovery evidence decisions replay stable identities, event time, and revision guards", async () => {
  const observed: unknown[] = [];
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    assignRecoveryCandidate: async (args) => {
      observed.push(args);
      return { draft: { id: args.draftId }, recoveryPhotos: [] };
    },
    rejectRecoveryCandidate: async (args) => {
      observed.push(args);
      return { draft: { id: args.draftId }, recoveryPhotos: [] };
    },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
  };

  const assignmentPayload = serializeOutboxPayload({
    draftId: "draft-recovery-1",
    photoId: "photo-recovery-1",
    candidateId: "candidate-recovery-1",
    assignmentId: "assignment-recovery-1",
    lineId: "line-1",
    productId: "product-1",
    reviewRevision: 7,
    productMatchRevision: 5,
  });
  const assignment = row({
    operation_id: "recovery-assignment-operation-1",
    kind: "receipt_recovery_assignment",
    payload_json: assignmentPayload.payloadJson,
    payload_hash: assignmentPayload.payloadHash,
    event_at: "2026-11-21T12:34:56.000Z",
  });
  await dispatchOutboxOperation(assignment, transport);
  await dispatchOutboxOperation({ ...assignment, state: "pending", attempts: 1 }, transport);

  const rejectionPayload = serializeOutboxPayload({
    draftId: "draft-recovery-2",
    photoId: "photo-recovery-2",
    candidateId: "candidate-recovery-2",
    reviewRevision: 3,
    productMatchRevision: 2,
  });
  await dispatchOutboxOperation(row({
    operation_id: "recovery-rejection-operation-1",
    kind: "receipt_recovery_rejection",
    payload_json: rejectionPayload.payloadJson,
    payload_hash: rejectionPayload.payloadHash,
    event_at: "2026-11-21T13:45:00.000Z",
  }), transport);

  assert.deepEqual(observed, [
    {
      draftId: "draft-recovery-1",
      photoId: "photo-recovery-1",
      candidateId: "candidate-recovery-1",
      assignmentId: "assignment-recovery-1",
      lineId: "line-1",
      productId: "product-1",
      reviewRevision: 7,
      productMatchRevision: 5,
      operationId: "recovery-assignment-operation-1",
      eventAt: "2026-11-21T12:34:56.000Z",
    },
    {
      draftId: "draft-recovery-1",
      photoId: "photo-recovery-1",
      candidateId: "candidate-recovery-1",
      assignmentId: "assignment-recovery-1",
      lineId: "line-1",
      productId: "product-1",
      reviewRevision: 7,
      productMatchRevision: 5,
      operationId: "recovery-assignment-operation-1",
      eventAt: "2026-11-21T12:34:56.000Z",
    },
    {
      draftId: "draft-recovery-2",
      photoId: "photo-recovery-2",
      candidateId: "candidate-recovery-2",
      reviewRevision: 3,
      productMatchRevision: 2,
      operationId: "recovery-rejection-operation-1",
      eventAt: "2026-11-21T13:45:00.000Z",
    },
  ]);
});

test("receipt review replay preserves operation identity, event time, and revision guards", async () => {
  const observed: unknown[] = [];
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    resolveDuplicateReview: async (args) => { observed.push(args); return { id: args.draftId }; },
    updateDraftPrintedTotal: async (args) => { observed.push(args); return { id: args.draftId }; },
    updateDraftPurchaseDate: async (args) => { observed.push(args); return { id: args.draftId }; },
    updateDraftLineAmount: async (args) => { observed.push(args); return { id: args.draftId }; },
    resolveDraftLineProduct: async (args) => { observed.push(args); return { id: args.draftId }; },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
  };

  const duplicate = serializeOutboxPayload({
    draftId: "draft-1",
    action: "distinct_purchase",
    reviewRevision: 3,
  });
  await dispatchOutboxOperation(row({
    operation_id: "duplicate-review-operation-1",
    kind: "receipt_duplicate_review",
    payload_json: duplicate.payloadJson,
    payload_hash: duplicate.payloadHash,
  }), transport);

  const printedTotal = serializeOutboxPayload({
    draftId: "draft-1",
    printedTotalMinor: 500,
    textEntryCharacters: 4,
    reviewRevision: 4,
  });
  await dispatchOutboxOperation(row({
    operation_id: "printed-total-operation-1",
    kind: "receipt_printed_total",
    payload_json: printedTotal.payloadJson,
    payload_hash: printedTotal.payloadHash,
  }), transport);

  const purchaseDate = serializeOutboxPayload({
    draftId: "draft-1", purchasedAt: "2026-07-14T20:45:00.000Z", reviewRevision: 5,
  });
  await dispatchOutboxOperation(row({
    operation_id: "purchase-date-operation-1",
    kind: "receipt_purchase_date",
    payload_json: purchaseDate.payloadJson,
    payload_hash: purchaseDate.payloadHash,
  }), transport);

  const amount = serializeOutboxPayload({
    draftId: "draft-1",
    lineId: "line-1",
    paidMinor: 199,
    reviewedRole: "deposit",
    textEntryCharacters: 5,
    reviewRevision: 5,
  });
  await dispatchOutboxOperation(row({
    operation_id: "line-amount-operation-1",
    kind: "receipt_line_amount",
    payload_json: amount.payloadJson,
    payload_hash: amount.payloadHash,
  }), transport);

  const invalid = serializeOutboxPayload({ draftId: "draft-1", lineId: "line-1", paidMinor: 199,
    reviewRevision: 5, reviewedRole: "discount" });
  await assert.rejects(dispatchOutboxOperation(row({
    kind: "receipt_line_amount", payload_json: invalid.payloadJson, payload_hash: invalid.payloadHash,
  }), transport), /Invalid receipt role/);

  const product = serializeOutboxPayload({
    draftId: "draft-1",
    lineId: "line-1",
    action: "match",
    productId: "product-1",
    reviewRevision: 6,
    productMatchRevision: 2,
  });
  await dispatchOutboxOperation(row({
    operation_id: "product-resolution-operation-1",
    kind: "receipt_product_resolution",
    payload_json: product.payloadJson,
    payload_hash: product.payloadHash,
  }), transport);

  assert.deepEqual(observed, [
    {
      draftId: "draft-1",
      action: "distinct_purchase",
      reviewRevision: 3,
      operationId: "duplicate-review-operation-1",
      eventAt: "2026-11-20T12:34:56.000Z",
    },
    {
      draftId: "draft-1",
      printedTotalMinor: 500,
      textEntryCharacters: 4,
      reviewRevision: 4,
      operationId: "printed-total-operation-1",
      eventAt: "2026-11-20T12:34:56.000Z",
    },
    {
      draftId: "draft-1",
      purchasedAt: "2026-07-14T20:45:00.000Z",
      reviewRevision: 5,
      operationId: "purchase-date-operation-1",
      eventAt: "2026-11-20T12:34:56.000Z",
    },
    {
      draftId: "draft-1",
      lineId: "line-1",
      paidMinor: 199,
      reviewedRole: "deposit",
      textEntryCharacters: 5,
      reviewRevision: 5,
      operationId: "line-amount-operation-1",
      eventAt: "2026-11-20T12:34:56.000Z",
    },
    {
      draftId: "draft-1",
      lineId: "line-1",
      action: "match",
      productId: "product-1",
      reviewRevision: 6,
      productMatchRevision: 2,
      operationId: "product-resolution-operation-1",
      eventAt: "2026-11-20T12:34:56.000Z",
    },
  ]);
});

test("persisted purchase-date commands reject invalid and extra fields before replay", async () => {
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    ...unexpectedFreshnessTransport,
  };
  for (const command of [
    { draftId: "draft-1", purchasedAt: "2026-02-30T12:00:00.000Z", reviewRevision: 2 },
    { draftId: "draft-1", purchasedAt: "2026-07-14T20:45:00.000Z", reviewRevision: -1 },
    { draftId: "draft-1", purchasedAt: "2026-07-14T20:45:00.000Z", reviewRevision: 2, extra: true },
  ]) {
    const payload = serializeOutboxPayload(command);
    await assert.rejects(() => dispatchOutboxOperation(row({
      operation_id: "purchase-date-invalid-replay-1",
      kind: "receipt_purchase_date",
      payload_json: payload.payloadJson,
      payload_hash: payload.payloadHash,
    }), transport), /invalid purchase date/);
  }
});

test("printed receipt total replay rejects negative and fractional amounts before transport", async () => {
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    ...unexpectedFreshnessTransport,
  };

  for (const printedTotalMinor of [-1, 1.5]) {
    const payload = serializeOutboxPayload({ draftId: "draft-1", printedTotalMinor, reviewRevision: 4 });
    await assert.rejects(
      () => dispatchOutboxOperation(row({
        operation_id: `printed-total-invalid-${printedTotalMinor}`,
        kind: "receipt_printed_total",
        payload_json: payload.payloadJson,
        payload_hash: payload.payloadHash,
      }), transport),
      /invalid printedTotalMinor/,
    );
  }
});

test("receipt review replay rejects invalid text-entry character counts before transport", async () => {
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    ...unexpectedFreshnessTransport,
  };

  for (const textEntryCharacters of [-1, 1.5, 65]) {
    const payload = serializeOutboxPayload({
      draftId: "draft-1",
      printedTotalMinor: 500,
      textEntryCharacters,
      reviewRevision: 4,
    });
    await assert.rejects(
      () => dispatchOutboxOperation(row({
        operation_id: `printed-total-invalid-text-entry-${textEntryCharacters}`,
        kind: "receipt_printed_total",
        payload_json: payload.payloadJson,
        payload_hash: payload.payloadHash,
      }), transport),
      /invalid textEntryCharacters/,
    );
  }
});

test("stocktake creation replay preserves the requested session and scope", async () => {
  let observed: unknown;
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    ...unexpectedFreshnessTransport,
    createStocktake: async (args) => {
      observed = args;
      return { id: args.sessionId, state: "open", items: [] };
    },
  };
  const payload = serializeOutboxPayload({ sessionId: "stocktake-1", locationScope: "fridge" });
  const result = await dispatchOutboxOperation(row({
    operation_id: "stocktake-create-operation-1",
    kind: "stocktake_create",
    payload_json: payload.payloadJson,
    payload_hash: payload.payloadHash,
  }), transport);

  assert.equal(result.kind, "stocktake_create");
  assert.deepEqual(observed, {
    sessionId: "stocktake-1",
    locationScope: "fridge",
    operationId: "stocktake-create-operation-1",
    eventAt: "2026-11-20T12:34:56.000Z",
  });
});

test("stocktake apply replay preserves the durable operation identity", async () => {
  let observed: unknown;
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    createStocktake: async () => { throw new Error("unexpected stocktake create"); },
    applyStocktake: async (args) => {
      observed = args;
      return { result: { sessionId: args.sessionId, corrections: [] }, pantry: [] };
    },
    cancelStocktake: async () => { throw new Error("unexpected stocktake cancel"); },
    updateStocktakeItem: async () => { throw new Error("unexpected stocktake item update"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    openLot: async () => { throw new Error("unexpected open lot"); },
    recordPrintedExpiry: async () => { throw new Error("unexpected printed expiry"); },
    recordFreshnessAssessment: async () => { throw new Error("unexpected freshness assessment"); },
  };
  const payload = serializeOutboxPayload({ sessionId: "stocktake-1" });
  const result = await dispatchOutboxOperation(
    row({
      operation_id: "stocktake-apply:stocktake-1",
      kind: "stocktake_apply",
      payload_json: payload.payloadJson,
      payload_hash: payload.payloadHash,
    }),
    transport,
  );

  assert.equal(result.kind, "stocktake_apply");
  assert.deepEqual(observed, {
    sessionId: "stocktake-1",
    operationId: "stocktake-apply:stocktake-1",
    eventAt: "2026-11-20T12:34:56.000Z",
  });
});

test("stocktake cancellation replay preserves the durable queue identity", async () => {
  let observed: unknown;
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    createStocktake: async () => { throw new Error("unexpected stocktake create"); },
    applyStocktake: async () => { throw new Error("unexpected stocktake apply"); },
    cancelStocktake: async (args) => {
      observed = args;
      return { id: args.sessionId, state: "cancelled", items: [] };
    },
    updateStocktakeItem: async () => { throw new Error("unexpected stocktake item update"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    openLot: async () => { throw new Error("unexpected open lot"); },
    recordPrintedExpiry: async () => { throw new Error("unexpected printed expiry"); },
    recordFreshnessAssessment: async () => { throw new Error("unexpected freshness assessment"); },
  };
  const payload = serializeOutboxPayload({ sessionId: "stocktake-1" });
  const result = await dispatchOutboxOperation(row({
    operation_id: "stocktake-cancel:stocktake-1",
    kind: "stocktake_cancel",
    payload_json: payload.payloadJson,
    payload_hash: payload.payloadHash,
  }), transport);

  assert.equal(result.kind, "stocktake_cancel");
  assert.deepEqual(observed, {
    sessionId: "stocktake-1",
    operationId: "stocktake-cancel:stocktake-1",
    eventAt: "2026-11-20T12:34:56.000Z",
  });
});

test("stocktake item replay preserves preconditions, operation identity, and event time", async () => {
  let observed: unknown;
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    createStocktake: async () => { throw new Error("unexpected stocktake create"); },
    applyStocktake: async () => { throw new Error("unexpected stocktake apply"); },
    cancelStocktake: async () => { throw new Error("unexpected stocktake cancel"); },
    updateStocktakeItem: async (args) => {
      observed = args;
      return { id: args.sessionId, state: "open", items: [] };
    },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    openLot: async () => { throw new Error("unexpected open lot"); },
    recordPrintedExpiry: async () => { throw new Error("unexpected printed expiry"); },
    recordFreshnessAssessment: async () => { throw new Error("unexpected freshness assessment"); },
  };
  const payload = serializeOutboxPayload({
    sessionId: "stocktake-1",
    itemId: "stocktake-item-1",
    action: "count",
    countedRemaining: 2,
    expectedState: "counted",
    expectedCountedRemaining: 1,
  });
  const result = await dispatchOutboxOperation(row({
    operation_id: "stocktake-item-operation-1",
    kind: "stocktake_item_update",
    payload_json: payload.payloadJson,
    payload_hash: payload.payloadHash,
  }), transport);

  assert.equal(result.kind, "stocktake_item_update");
  assert.deepEqual(observed, {
    sessionId: "stocktake-1",
    itemId: "stocktake-item-1",
    action: "count",
    countedRemaining: 2,
    expectedState: "counted",
    expectedCountedRemaining: 1,
    operationId: "stocktake-item-operation-1",
    eventAt: "2026-11-20T12:34:56.000Z",
  });
});

test("pending stocktake edits project in queue order while failed edits do not", () => {
  const stocktake = {
    id: "stocktake-1",
    state: "open" as const,
    createdAt: "2026-11-20T12:00:00.000Z",
    items: [{
      id: "stocktake-item-1",
      lotId: "lot-1",
      productId: "product-1",
      displayName: "Milk",
      expectedRemaining: 1,
      unit: "piece" as const,
      state: "unseen" as const,
    }],
  };
  const firstPayload = serializeOutboxPayload({
    sessionId: stocktake.id,
    itemId: "stocktake-item-1",
    action: "count",
    countedRemaining: 2,
    expectedState: "unseen",
  });
  const secondPayload = serializeOutboxPayload({
    sessionId: stocktake.id,
    itemId: "stocktake-item-1",
    action: "skip",
    expectedState: "counted",
    expectedCountedRemaining: 2,
  });
  const failedPayload = serializeOutboxPayload({
    sessionId: stocktake.id,
    itemId: "stocktake-item-1",
    action: "count",
    countedRemaining: 9,
    expectedState: "skipped",
  });
  const projected = projectPendingStocktakeMutations(stocktake, [
    row({ operation_id: "stocktake-item-1", kind: "stocktake_item_update", payload_json: firstPayload.payloadJson, payload_hash: firstPayload.payloadHash }),
    row({ operation_id: "stocktake-item-2", kind: "stocktake_item_update", payload_json: secondPayload.payloadJson, payload_hash: secondPayload.payloadHash }),
    row({ operation_id: "stocktake-item-3", kind: "stocktake_item_update", payload_json: failedPayload.payloadJson, payload_hash: failedPayload.payloadHash, state: "failed" }),
  ]);

  assert.equal(projected?.items[0]?.state, "skipped");
  assert.equal(projected?.items[0]?.countedRemaining, undefined);

  const cancelPayload = serializeOutboxPayload({ sessionId: stocktake.id });
  assert.equal(projectPendingStocktakeMutations(stocktake, [
    row({
      operation_id: "stocktake-cancel:stocktake-1",
      kind: "stocktake_cancel",
      payload_json: cancelPayload.payloadJson,
      payload_hash: cancelPayload.payloadHash,
    }),
  ]), null);
});

test("operation identity rejects changed payload reuse", () => {
  const persisted = row();
  assert.doesNotThrow(() => assertOperationPayloadCompatible(persisted, persisted.kind, persisted.payload_json));
  const changed = serializeOutboxPayload({
    sessionId: "intake-1",
    draftId: "draft-1",
    reviewRevision: 3,
    productMatchRevision: 4,
    lineIds: ["line-2"],
  });
  assert.throws(
    () => assertOperationPayloadCompatible(persisted, persisted.kind, changed.payloadJson),
    /different payload/,
  );
});

test("startup recovery makes interrupted sends retryable without changing permanent failures", () => {
  assert.equal(recoveredOutboxState("sending"), "pending");
  assert.equal(recoveredOutboxState("pending"), "pending");
  assert.equal(recoveredOutboxState("failed"), "failed");
});

test("stock action preconditions, correction, and undo replay preserve original eventAt", async () => {
  const events: string[] = [];
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    stockAction: async (args) => {
      events.push(`${args.operationId}:${args.eventAt}:${args.expectedRemaining ?? "legacy"}`);
      return {};
    },
    correctStock: async (args) => {
      events.push(`${args.operationId}:${args.eventAt}:${args.expectedRemaining}->${args.correctedRemaining}`);
      return {};
    },
    undoMovement: async (args) => {
      events.push(`${args.operationId}:${args.eventAt}`);
      return {};
    },
    ...unexpectedFreshnessTransport,
  };

  const stockPayload = serializeOutboxPayload({ lotId: "lot-1", kind: "consume", quantity: 2, unit: "piece" });
  await dispatchOutboxOperation(row({
    operation_id: "consume-operation-1",
    kind: "consume",
    payload_json: stockPayload.payloadJson,
    payload_hash: stockPayload.payloadHash,
  }), transport);

  const guardedStockPayload = serializeOutboxPayload({
    lotId: "lot-1",
    kind: "discard",
    expectedRemaining: 3,
    quantity: 1,
    unit: "piece",
  });
  await dispatchOutboxOperation(row({
    operation_id: "discard-operation-1",
    kind: "discard",
    payload_json: guardedStockPayload.payloadJson,
    payload_hash: guardedStockPayload.payloadHash,
  }), transport);

  const correctionPayload = serializeOutboxPayload({
    lotId: "lot-1",
    expectedRemaining: 3,
    correctedRemaining: 5.5,
    unit: "piece",
  });
  const correction = await dispatchOutboxOperation(row({
    operation_id: "correction-operation-1",
    kind: "correction",
    payload_json: correctionPayload.payloadJson,
    payload_hash: correctionPayload.payloadHash,
  }), transport);
  assert.equal(correction.kind, "stock_correction");

  const undoPayload = serializeOutboxPayload({ movementId: "movement-1" });
  await dispatchOutboxOperation(row({
    operation_id: "undo-operation-1",
    kind: "undo_movement",
    payload_json: undoPayload.payloadJson,
    payload_hash: undoPayload.payloadHash,
  }), transport);

  assert.deepEqual(events, [
    "consume-operation-1:2026-11-20T12:34:56.000Z:legacy",
    "discard-operation-1:2026-11-20T12:34:56.000Z:3",
    "correction-operation-1:2026-11-20T12:34:56.000Z:3->5.5",
    "undo-operation-1:2026-11-20T12:34:56.000Z",
  ]);
});

test("freshness replay preserves operation identity, event time, and evidence payload", async () => {
  const observed: unknown[] = [];
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    createStocktake: async () => { throw new Error("unexpected stocktake create"); },
    applyStocktake: async () => { throw new Error("unexpected stocktake apply"); },
    cancelStocktake: async () => { throw new Error("unexpected stocktake cancel"); },
    updateStocktakeItem: async () => { throw new Error("unexpected stocktake item update"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    openLot: async (args) => { observed.push(args); return []; },
    recordPrintedExpiry: async (args) => { observed.push(args); return []; },
    recordFreshnessAssessment: async (args) => { observed.push(args); return []; },
  };

  const opened = serializeOutboxPayload({ lotId: "lot-1" });
  await dispatchOutboxOperation(row({
    operation_id: "open-lot-operation-1",
    kind: "open_lot",
    payload_json: opened.payloadJson,
    payload_hash: opened.payloadHash,
  }), transport);

  const expiry = serializeOutboxPayload({ lotId: "lot-1", date: "2026-11-30", source: "manual_entry" });
  await dispatchOutboxOperation(row({
    operation_id: "printed-expiry-operation-1",
    kind: "printed_expiry",
    payload_json: expiry.payloadJson,
    payload_hash: expiry.payloadHash,
  }), transport);

  const freshness = serializeOutboxPayload({ lotId: "lot-1", assessment: "use_soon", note: "softening" });
  await dispatchOutboxOperation(row({
    operation_id: "freshness-operation-1",
    kind: "freshness_assessment",
    payload_json: freshness.payloadJson,
    payload_hash: freshness.payloadHash,
  }), transport);

  assert.deepEqual(observed, [
    {
      lotId: "lot-1",
      operationId: "open-lot-operation-1",
      eventAt: "2026-11-20T12:34:56.000Z",
    },
    {
      lotId: "lot-1",
      date: "2026-11-30",
      source: "manual_entry",
      operationId: "printed-expiry-operation-1",
      eventAt: "2026-11-20T12:34:56.000Z",
    },
    {
      lotId: "lot-1",
      assessment: "use_soon",
      note: "softening",
      operationId: "freshness-operation-1",
      eventAt: "2026-11-20T12:34:56.000Z",
    },
  ]);
});

test("queue replay stops after the first failure so dependent operations cannot overtake it", async () => {
  const attempted: string[] = [];
  const rows = [row({ operation_id: "first" }), row({ operation_id: "second" }), row({ operation_id: "third" })];
  const result = await replayOutboxRowsInOrder(rows, async (item) => {
    attempted.push(item.operation_id);
    if (item.operation_id === "second") throw new Error("offline");
  });
  assert.deepEqual(result, { succeeded: 1, failed: 1 });
  assert.deepEqual(attempted, ["first", "second"]);
});

test("permanent replay failures exclude network-like retry statuses", () => {
  assert.equal(isPermanentReplayFailure({ status: 400 }), true);
  assert.equal(isPermanentReplayFailure({ status: 409 }), true);
  assert.equal(isPermanentReplayFailure({ status: 404 }), true);
  assert.equal(isPermanentReplayFailure({ status: 408 }), false);
  assert.equal(isPermanentReplayFailure({ status: 429 }), false);
  assert.equal(isPermanentReplayFailure({ status: 503 }), false);
  assert.equal(isPermanentReplayFailure(new Error("network unavailable")), false);
  assert.equal(replayFailureState({ status: 400 }), "failed");
  assert.equal(replayFailureState({ status: 409 }), "failed");
  assert.equal(replayFailureState({ status: 408 }), "pending");
  assert.equal(replayFailureState({ status: 429 }), "pending");
  assert.equal(replayFailureState({ status: 503 }), "pending");
  assert.equal(replayFailureState(new Error("network unavailable")), "pending");
});

test("corrupted persisted payload is rejected locally and becomes explicit failed recovery state", async () => {
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    confirmPurchase: async () => { throw new Error("transport should not be called"); },
    stockAction: async () => { throw new Error("transport should not be called"); },
    correctStock: async () => { throw new Error("transport should not be called"); },
    undoMovement: async () => { throw new Error("transport should not be called"); },
    ...unexpectedFreshnessTransport,
  };
  const corrupted = row({ payload_json: '{"draftId":"changed"}' });
  let failure: unknown;
  try {
    await dispatchOutboxOperation(corrupted, transport);
  } catch (reason) {
    failure = reason;
  }
  assert.ok(failure instanceof Error);
  assert.match(failure.message, /payload digest does not match/);
  assert.equal(replayFailureState(failure), "failed");
});

test("confirmation results rotate only after partial success and complete only after final success", () => {
  assert.equal(confirmationSessionTransition({ confirmation: { fullyConfirmed: false } }), "renew");
  assert.equal(confirmationSessionTransition({ confirmation: { fullyConfirmed: true } }), "complete");
  assert.throws(() => confirmationSessionTransition({ confirmation: {} }), /invalid confirmation result/);
});

test("quantity correction replay preserves the durable identity and refuses invalid evidence", async () => {
  const observed: unknown[] = [];
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    updateDraftLineQuantity: async (args) => { observed.push(args); return { draft: { id: args.draftId }, recoveryPhotos: [] }; },
  };
  const command = {
    draftId: "draft-1", lineId: "line-1", reviewRevision: 5,
    acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: { value: 500, unit: "g" },
  };
  function persisted(payload: object) {
    const serialized = serializeOutboxPayload(payload);
    return row({ operation_id: "quantity-operation-1", kind: "receipt_line_quantity", payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash });
  }
  const pending = persisted(command);
  const first = await dispatchOutboxOperation(pending, transport);
  const second = await dispatchOutboxOperation({ ...pending, attempts: 2 }, transport);
  assert.deepEqual(first, second);
  assert.deepEqual(observed, Array(2).fill({ ...command, operationId: pending.operation_id, eventAt: pending.event_at }));
  await assert.rejects(dispatchOutboxOperation(persisted({ ...command, acquisitionQuantity: { value: 2, unit: "kg" } }), transport), /invalid quantity correction/);
  assert.equal(observed.length, 2);

  const single = { ...command, acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null, verifiedPaidMinor: 169 };
  const retry = { ...persisted(single), operation_id: "one-item-review", attempts: 2 };
  await dispatchOutboxOperation(retry, transport);
  assert.deepEqual(observed[2], { ...single, operationId: retry.operation_id, eventAt: retry.event_at });
  await assert.rejects(dispatchOutboxOperation(persisted({ ...command, verifiedPaidMinor: 169 }), transport),
    /invalid quantity correction/);
  assert.equal(observed.length, 3);
});

test("price check replay preserves the durable identity and refuses invalid evidence", async () => {
  const observed: unknown[] = [];
  const transport: ReplayTransport = {
    shoppingCommand: async () => { throw new Error("unexpected shopping command"); },
    preparationCommand: async () => { throw new Error("unexpected preparation command"); },
    ...unexpectedFreshnessTransport,
    confirmPurchase: async () => { throw new Error("unexpected confirmation"); },
    stockAction: async () => { throw new Error("unexpected stock action"); },
    correctStock: async () => { throw new Error("unexpected stock correction"); },
    undoMovement: async () => { throw new Error("unexpected undo"); },
    verifyReceiptPrices: async (args) => { observed.push(args); return { id: args.draftId }; },
  };
  const command = { draftId: "draft-1", reviewRevision: 5, role: "stock", paidMinor: 100, lineIds: ["one", "three"] };
  function persisted(payload: object) {
    const serialized = serializeOutboxPayload(payload);
    return row({ operation_id: "price-check-1", kind: "receipt_price_check", payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash });
  }
  const pending = persisted(command);
  const first = await dispatchOutboxOperation(pending, transport);
  assert.deepEqual(await dispatchOutboxOperation({ ...pending, attempts: 2 }, transport), first);
  assert.deepEqual(observed, Array(2).fill({ ...command, operationId: pending.operation_id, eventAt: pending.event_at }));
  for (const invalid of [{ lineIds: ["one", "one"] }, { paidMinor: 0 }, { verifiedPaidMinor: 100 }]) {
    await assert.rejects(dispatchOutboxOperation(persisted({ ...command, ...invalid }), transport), /invalid receipt price check/i);
  }
  assert.equal(observed.length, 2);
});
