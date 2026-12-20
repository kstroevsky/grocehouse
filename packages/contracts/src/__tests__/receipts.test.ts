import assert from "node:assert/strict";
import test from "node:test";
import {
  barcodeLookupRequestSchema,
  confirmDraftRequestSchema,
  confirmPurchaseRequestSchema,
  createFixtureDraftRequestSchema,
  moneySchema,
  priceBasisSchema,
  quantitySchema,
  receiptDraftSchema,
  receiptIntegrityCheckSchema,
  receiptLineCandidateSchema,
  receiptLineRoleSchema,
  receiptRecoveryAssignmentRequestSchema,
  receiptRecoveryCandidateRequestSchema,
  receiptRetryActionRequestSchema,
  resolveDraftLineProductRequestSchema,
  resolveDuplicateReviewRequestSchema,
  updateDraftLineRequestSchema,
  receiptLineQuantityCorrectionSchema,
  receiptLineQuantityCommandSchema,
  updateDraftLineQuantityRequestSchema,
} from "@groceries/contracts";

const operationId = "operation-0001";
const eventAt = "2026-11-21T12:00:00.000Z";
const money = { minor: 129, currency: "EUR" as const };
const receiptDraft = {
  id: "draft-001",
  storeName: "Edeka",
  purchasedAt: eventAt,
  currency: "EUR" as const,
  printedTotal: money,
  parser: { provider: "test-parser", version: "1" },
  lines: [{
    id: "line-001",
    sequence: 0,
    rawText: "MILK 1L",
    role: "stock" as const,
    paidAmount: money,
  }],
};

test("receipt primitives preserve supported roles, price bases and integrity evidence", () => {
  const roles = ["stock", "discount", "deposit", "bag", "tax", "tender", "total", "other"];
  for (const role of roles) assert.equal(receiptLineRoleSchema.parse(role), role);

  assert.deepEqual(moneySchema.parse(money), money);
  assert.deepEqual(quantitySchema.parse({ value: 1, unit: "l" }), { value: 1, unit: "l" });

  const priceBases = [
    { kind: "line", paid: money },
    { kind: "package", paid: money, packages: 2 },
    { kind: "piece", paid: money, pieces: 3 },
    { kind: "mass", paid: money, quantity: { value: 500, unit: "g" } },
    { kind: "volume", paid: money, quantity: { value: 1, unit: "l" } },
  ];
  for (const priceBasis of priceBases) assert.deepEqual(priceBasisSchema.parse(priceBasis), priceBasis);

  const line = {
    ...receiptDraft.lines[0],
    acquisitionQuantity: { value: 1, unit: "l" },
    explicitCount: 2,
    priceBasis: priceBases[2],
    productId: "product-001",
    productResolution: "manual",
    confidence: 0.9,
    confirmationState: "pending",
  };
  assert.deepEqual(receiptLineCandidateSchema.parse(line), line);

  const integrityCheck = {
    rule: "receipt_total",
    state: "insufficient_evidence",
    message: "The printed total is partially unreadable",
    evidence: { unreadableLines: ["line-002"] },
  };
  assert.deepEqual(receiptIntegrityCheckSchema.parse(integrityCheck), integrityCheck);
  assert.equal(receiptIntegrityCheckSchema.safeParse({ ...integrityCheck, state: "unknown" }).success, false);
  assert.deepEqual(receiptDraftSchema.parse(receiptDraft), receiptDraft);
});

test("purchase confirmation preserves the current nested receipt payload", () => {
  const payload = { operationId, draft: receiptDraft };
  assert.deepEqual(confirmPurchaseRequestSchema.parse(payload), payload);
  assert.equal(confirmPurchaseRequestSchema.safeParse({ operationId }).success, false);
  assert.equal(confirmPurchaseRequestSchema.safeParse({ operationId: "short", draft: receiptDraft }).success, false);
});

test("fixture draft creation validates its intake identity and fixture", () => {
  const payload = { intakeId: "intake-0001", fixtureId: "edeka", originalName: "receipt.png" };
  assert.deepEqual(createFixtureDraftRequestSchema.parse(payload), payload);
  assert.equal(createFixtureDraftRequestSchema.safeParse({ ...payload, fixtureId: "unknown" }).success, false);
});

test("confirmation supports legacy requests and paired revision preconditions", () => {
  const legacy = { operationId };
  const guarded = { operationId, reviewRevision: 3, productMatchRevision: 5 };
  assert.deepEqual(confirmDraftRequestSchema.parse(legacy), legacy);
  assert.deepEqual(confirmDraftRequestSchema.parse(guarded), guarded);
  assert.equal(confirmDraftRequestSchema.safeParse({ operationId, reviewRevision: 3 }).success, false);
  assert.equal(confirmDraftRequestSchema.safeParse({ operationId, productMatchRevision: 5 }).success, false);
  assert.equal(confirmDraftRequestSchema.safeParse({ ...guarded, lineIds: ["line-1", "line-1"] }).success, false);
});

test("receipt review mutations preserve legacy shapes and require complete guards", () => {
  assert.deepEqual(resolveDuplicateReviewRequestSchema.parse({ action: "same_purchase" }), {
    action: "same_purchase",
  });
  assert.equal(resolveDuplicateReviewRequestSchema.safeParse({ action: "same_purchase", operationId }).success, false);

  assert.deepEqual(updateDraftLineRequestSchema.parse({ paidMinor: 129 }), { paidMinor: 129 });
  assert.deepEqual(
    updateDraftLineRequestSchema.parse({ paidMinor: 129, operationId, reviewRevision: 3 }),
    { paidMinor: 129, operationId, reviewRevision: 3 },
  );
  assert.equal(updateDraftLineRequestSchema.safeParse({ paidMinor: 129, reviewRevision: 3 }).success, false);

  const legacyDecision = { action: "match", productId: "product-001", source: "manual" };
  const guardedDecision = { ...legacyDecision, operationId, reviewRevision: 3, productMatchRevision: 5 };
  assert.deepEqual(resolveDraftLineProductRequestSchema.parse(legacyDecision), legacyDecision);
  assert.deepEqual(resolveDraftLineProductRequestSchema.parse(guardedDecision), guardedDecision);
  assert.equal(resolveDraftLineProductRequestSchema.safeParse({ ...legacyDecision, operationId }).success, false);
});

test("receipt retry actions distinguish global queue recovery from package-detection retry", () => {
  const queued = { action: "queued_changes", operationId, eventAt } as const;
  const detection = {
    action: "recovery_photo_detection",
    draftId: "draft-001",
    photoId: "photo-001",
    operationId,
    eventAt,
  } as const;

  assert.deepEqual(receiptRetryActionRequestSchema.parse(queued), queued);
  assert.deepEqual(receiptRetryActionRequestSchema.parse(detection), detection);
  assert.equal(receiptRetryActionRequestSchema.safeParse({ ...queued, operationId: "short" }).success, false);
  assert.equal(receiptRetryActionRequestSchema.safeParse({ ...detection, photoId: "" }).success, false);
  assert.equal(receiptRetryActionRequestSchema.safeParse({ ...queued, draftId: "draft-001" }).success, true);
});

test("barcode lookup accepts legacy and guarded requests but rejects partial preconditions", () => {
  const legacy = { barcode: "8711327624511" };
  const guarded = { ...legacy, operationId, reviewRevision: 3, productMatchRevision: 5 };
  assert.deepEqual(barcodeLookupRequestSchema.parse(legacy), legacy);
  assert.deepEqual(barcodeLookupRequestSchema.parse(guarded), guarded);
  assert.equal(barcodeLookupRequestSchema.safeParse({ barcode: "123", operationId }).success, false);
  assert.equal(barcodeLookupRequestSchema.safeParse({ ...legacy, operationId, reviewRevision: 3 }).success, false);
});

test("recovery assignment accepts legacy and guarded decisions and validates candidates", () => {
  const legacy = {
    action: "assign",
    assignmentId: "assignment-001",
    lineId: "line-001",
    productId: "product-001",
  };
  const guarded = { ...legacy, operationId, reviewRevision: 3, productMatchRevision: 5 };
  assert.deepEqual(receiptRecoveryAssignmentRequestSchema.parse(legacy), legacy);
  assert.deepEqual(receiptRecoveryAssignmentRequestSchema.parse(guarded), guarded);
  assert.equal(receiptRecoveryAssignmentRequestSchema.safeParse({ ...legacy, operationId }).success, false);
  assert.equal(receiptRecoveryAssignmentRequestSchema.safeParse({ action: "reject" }).success, true);

  const candidate = {
    candidateId: "candidate-001",
    provider: "vision",
    packQuantity: { value: 2, unit: "piece" },
    sourceRegion: { page: 0, x: 0.1, y: 0.2, width: 0.3, height: 0.2 },
  };
  assert.deepEqual(receiptRecoveryCandidateRequestSchema.parse(candidate), candidate);
});

test("quantity corrections distinguish counted packages and measured totals at every boundary", () => {
  const valid = [
    { acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: { value: 500, unit: "g" } },
    { acquisitionQuantity: { value: 3, unit: "piece" }, packageQuantity: null },
    { acquisitionQuantity: { value: 0.75, unit: "kg" }, packageQuantity: null },
    { acquisitionQuantity: { value: 1.5, unit: "l" }, packageQuantity: null },
  ];
  for (const correction of valid) {
    assert.deepEqual(receiptLineQuantityCorrectionSchema.parse(correction), correction);
    assert.ok(receiptLineQuantityCommandSchema.safeParse({ ...correction, draftId: "draft", lineId: "line", reviewRevision: 0 }).success);
    assert.ok(updateDraftLineQuantityRequestSchema.safeParse({ ...correction, operationId, reviewRevision: 0, eventAt }).success);
  }
  for (const acquisitionQuantity of [
    { value: 0, unit: "piece" }, { value: -1, unit: "g" }, { value: 1.5, unit: "piece" },
    { value: Infinity, unit: "g" }, { value: 1_000_001, unit: "ml" }, { value: 1, unit: "oz" },
  ]) assert.equal(receiptLineQuantityCorrectionSchema.safeParse({ acquisitionQuantity, packageQuantity: null }).success, false);
  const invalid = [
    { acquisitionQuantity: valid[2]!.acquisitionQuantity, packageQuantity: valid[0]!.packageQuantity },
    { acquisitionQuantity: valid[0]!.acquisitionQuantity },
    { ...valid[0], unexpected: true },
    { ...valid[0], packageQuantity: { value: 1.5, unit: "piece" } },
  ];
  for (const correction of invalid) {
    assert.equal(receiptLineQuantityCorrectionSchema.safeParse(correction).success, false);
    assert.equal(receiptLineQuantityCommandSchema.safeParse({ ...correction, draftId: "draft", lineId: "line", reviewRevision: 0 }).success, false);
    assert.equal(updateDraftLineQuantityRequestSchema.safeParse({ ...correction, operationId, reviewRevision: 0 }).success, false);
  }
  assert.equal(updateDraftLineQuantityRequestSchema.safeParse({ ...valid[0], operationId }).success, false);
  assert.equal(updateDraftLineQuantityRequestSchema.safeParse({ ...valid[0], reviewRevision: 0 }).success, false);
  assert.equal(updateDraftLineQuantityRequestSchema.safeParse({ ...valid[0], operationId, reviewRevision: -1 }).success, false);
  assert.ok(updateDraftLineRequestSchema.safeParse({ paidMinor: 129 }).success);
});

test("combined verification only accepts one piece with an explicit positive price and no package evidence", () => {
  const valid = { acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null, verifiedPaidMinor: 120 };
  const command = { ...valid, draftId: "draft", lineId: "line", reviewRevision: 3 };
  assert.deepEqual(receiptLineQuantityCommandSchema.parse(command), command);
  for (const invalid of [
    { verifiedPaidMinor: 0 }, { verifiedPaidMinor: 1.5 },
    { acquisitionQuantity: { value: 2, unit: "piece" } },
    { acquisitionQuantity: { value: 1, unit: "kg" } },
    { packageQuantity: { value: 500, unit: "ml" } },
  ]) {
    assert.equal(receiptLineQuantityCorrectionSchema.safeParse({ ...valid, ...invalid }).success, false);
    assert.equal(receiptLineQuantityCommandSchema.safeParse({ ...command, ...invalid }).success, false);
    assert.equal(updateDraftLineQuantityRequestSchema.safeParse({
      ...valid, ...invalid, operationId: "review-single", reviewRevision: 3,
    }).success, false);
  }
});

test("receipt review accepts an optional price box and preserves legacy label-only regions", () => {
  const label = { page: 0, x: 0.1, y: 0.2, width: 0.3, height: 0.02 };
  const price = { page: 0, x: 0.7, y: 0.18, width: 0.1, height: 0.02 };
  const line = receiptDraft.lines[0]!;
  for (const sourceRegion of [label, { ...label, price }]) {
    assert.deepEqual(receiptLineCandidateSchema.parse({ ...line, sourceRegion }).sourceRegion, sourceRegion);
  }
  assert.equal(receiptLineCandidateSchema.safeParse({
    ...line, sourceRegion: { ...label, price: { ...price, width: -1 } },
  }).success, false);
});
