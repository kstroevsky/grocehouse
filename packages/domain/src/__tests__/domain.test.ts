import assert from "node:assert/strict";
import test from "node:test";
import { confirmPurchase, confirmPurchaseSubset, consumeFromLot, createLedger, eur, normalizeQuantity, reconcileReceipt, reverseMovement, type ReceiptDraft } from "../index.js";

const weighted: ReceiptDraft = {
  id: "receipt-weighted",
  storeName: "Synthetic Markt",
  purchasedAt: "2026-11-15T10:00:00.000Z",
  currency: "EUR",
  printedTotal: eur(410),
  parser: { provider: "fixture", version: "1" },
  lines: [
    { id: "apple", sequence: 1, rawText: "AEPFEL 0,426 kg x 3,49/kg", role: "stock", paidAmount: eur(149), acquisitionQuantity: { value: 0.426, unit: "kg" }, productId: "generic-apples", priceBasis: { kind: "mass", paid: eur(149), quantity: { value: 0.426, unit: "kg" } } },
    { id: "product", sequence: 2, rawText: "PRODUCT", role: "stock", paidAmount: eur(249), acquisitionQuantity: { value: 1, unit: "piece" }, productId: "product-1", priceBasis: { kind: "line", paid: eur(249) } },
    { id: "discount", sequence: 3, rawText: "RABATT", role: "discount", paidAmount: eur(-13) },
    { id: "pfand", sequence: 4, rawText: "PFAND", role: "deposit", paidAmount: eur(25) },
  ],
};

test("normalizes physical quantities without changing their dimension", () => {
  assert.deepEqual(normalizeQuantity({ value: 0.426, unit: "kg" }), { value: 426, unit: "g", dimension: "mass" });
  assert.deepEqual(normalizeQuantity({ value: 1.25, unit: "l" }), { value: 1250, unit: "ml", dimension: "volume" });
});

test("reconciles signed receipt lines exactly in minor units", () => {
  assert.deepEqual(reconcileReceipt(weighted), {
    computed: eur(410),
    printed: eur(410),
    residualMinor: 0,
    balanced: true,
    state: "pass",
  });
});

test("reconciliation excludes tax, tender, and total summary rows", () => {
  const withSummaries = structuredClone(weighted);
  withSummaries.lines.push(
    { id: "vat", sequence: 5, rawText: "MwSt 7%", role: "tax", paidAmount: eur(20) },
    { id: "cash", sequence: 6, rawText: "BAR", role: "tender", paidAmount: eur(-410) },
    { id: "printed-total", sequence: 7, rawText: "SUMME", role: "total", paidAmount: eur(410) },
  );

  assert.equal(reconcileReceipt(withSummaries).computed?.minor, 410);
  assert.equal(reconcileReceipt(withSummaries).balanced, true);
});

test("reconciliation requires classified monetary lines", () => {
  const withUnknownLine = structuredClone(weighted);
  withUnknownLine.lines.push({
    id: "unknown-fee",
    sequence: 5,
    rawText: "SERVICE",
    role: "other",
    paidAmount: eur(10),
  });

  const reconciliation = reconcileReceipt(withUnknownLine);
  assert.equal(reconciliation.state, "insufficient_evidence");
  assert.equal(reconciliation.balanced, false);
  assert.equal(reconciliation.computed, null);
  assert.equal(reconciliation.residualMinor, null);
  assert.throws(
    () => confirmPurchase({ operationId: "unknown-line-op", draft: withUnknownLine }, createLedger()),
    /state=insufficient_evidence/,
  );
});

test("confirmation creates exactly one purchase movement per stock-bearing line", () => {
  const result = confirmPurchase({ operationId: "op-weighted", draft: weighted }, createLedger());
  assert.equal(result.purchase.lines.length, 4);
  assert.equal(result.lots.length, 2);
  assert.equal(result.movements.length, 2);
  assert.equal(result.prices.length, 2);
  assert.deepEqual(result.movements.map((m) => m.purchaseLineId), result.purchase.lines.filter((l) => l.role === "stock").map((l) => l.id));
});

test("full confirmation rejects stock lines that still require review or product evidence", () => {
  const lowConfidence = structuredClone(weighted);
  lowConfidence.lines[0]!.confidence = 0;
  const lowConfidenceLedger = createLedger();
  assert.throws(
    () => confirmPurchase({ operationId: "low-confidence-op", draft: lowConfidence }, lowConfidenceLedger),
    /apple \(requires_review\)/,
  );
  assert.equal(lowConfidenceLedger.confirmationsByOperationId.size, 0);

  const unresolved = structuredClone(weighted);
  delete unresolved.lines[0]!.productId;
  const unresolvedLedger = createLedger();
  assert.throws(
    () => confirmPurchase({ operationId: "unresolved-op", draft: unresolved }, unresolvedLedger),
    /apple \(unresolved_evidence\)/,
  );
  assert.equal(unresolvedLedger.confirmationsByOperationId.size, 0);
});

test("retry with the same operation id returns the original result with no duplicate effect", () => {
  const ledger = createLedger();
  const first = confirmPurchase({ operationId: "stable-op", draft: weighted }, ledger);
  const retry = confirmPurchase({ operationId: "stable-op", draft: structuredClone(weighted) }, ledger);
  assert.equal(retry, first);
  assert.equal(ledger.confirmationsByOperationId.size, 1);
});

test("an exact full-confirmation replay returns its committed result before readiness checks", () => {
  const ledger = createLedger();
  const first = confirmPurchase({ operationId: "stable-replay-op", draft: weighted }, ledger);
  const changed = structuredClone(weighted);
  changed.lines[0]!.confidence = 0;

  const replay = confirmPurchase({ operationId: "stable-replay-op", draft: changed }, ledger);
  assert.equal(replay, first);
  assert.equal(ledger.confirmationsByOperationId.size, 1);
});

test("price basis survives stock normalization", () => {
  const result = confirmPurchase({ operationId: "op-price-basis", draft: weighted }, createLedger());
  const appleLot = result.lots.find((lot) => lot.productId === "generic-apples");
  const applePrice = result.prices.find((price) => price.productId === "generic-apples");
  assert.equal(appleLot?.acquired.value, 426);
  assert.equal(appleLot?.acquired.unit, "g");
  assert.deepEqual(applePrice?.basis, { kind: "mass", paid: eur(149), quantity: { value: 0.426, unit: "kg" } });
});

test("an unbalanced draft cannot create partial stock", () => {
  const ledger = createLedger();
  const broken = structuredClone(weighted);
  broken.printedTotal = eur(411);
  assert.throws(() => confirmPurchase({ operationId: "broken-op", draft: broken }, ledger), /does not reconcile/);
  assert.equal(ledger.confirmationsByOperationId.size, 0);
});

test("a missing printed total permits a non-final verified subset but blocks receipt completion", () => {
  const draft = structuredClone(weighted);
  draft.printedTotal = null;
  draft.lines = draft.lines.filter((line) => line.role === "stock");

  const partial = confirmPurchaseSubset({
    operationId: "missing-total-partial",
    draft,
    lineIds: ["apple"],
  });
  assert.equal(partial.purchase.printedTotal, null);
  assert.deepEqual(partial.purchase.lines.map((line) => line.sourceLineId), ["apple"]);
  assert.equal(partial.lots.length, 1);
  assert.equal(partial.movements.length, 1);
  assert.equal(partial.prices.length, 1);

  const afterPartial = structuredClone(draft);
  afterPartial.lines.find((line) => line.id === "apple")!.confirmationState = "confirmed";
  assert.throws(
    () => confirmPurchaseSubset({
      operationId: "missing-total-final",
      draft: afterPartial,
      lineIds: ["product"],
    }),
    /cannot be completed while receipt-level integrity evidence is unresolved/,
  );
});

test("consume and undo are represented as explicit movements", () => {
  const result = confirmPurchase({ operationId: "op-consume", draft: weighted }, createLedger());
  const lot = result.lots[0]!;
  const consumed = consumeFromLot({ lot, quantity: { value: 100, unit: "g", dimension: "mass" }, operationId: "consume-1", occurredAt: "2026-11-15T11:00:00.000Z" });
  assert.equal(consumed.lot.remaining.value, 326);
  const reversal = reverseMovement({ movement: consumed.movement, operationId: "undo-1", occurredAt: "2026-11-15T11:01:00.000Z" });
  assert.equal(reversal.kind, "reversal");
  assert.equal(reversal.reversesMovementId, consumed.movement.id);
});

test("duplicate produce lines keep their own paid basis while basket discounts and deposit returns stay separate", () => {
  const draft = structuredClone(weighted);
  draft.lines.push({ ...draft.lines[0]!, id: "apple-2", sequence: 5 },
    { id: "return", sequence: 6, rawText: "PFAND RETOUR", role: "deposit", paidAmount: eur(-25) });
  draft.printedTotal = eur(534);
  const ledger = createLedger();
  const result = confirmPurchase({ operationId: "basket-repeat", draft }, ledger);
  assert.deepEqual(result.prices.map(row => row.paid.minor), [149, 249, 149]);
  assert.deepEqual(result.lots.map(lot => lot.acquired.value), [426, 1, 426]);
  assert.equal(new Set(result.prices.map(row => row.purchaseLineId)).size, 3);
  assert.deepEqual(result.purchase.lines.map(line => line.paidAmount.minor), [149, 249, -13, 25, 149, -25]);
  assert.equal(confirmPurchase({ operationId: "basket-repeat", draft }, ledger), result);
});
