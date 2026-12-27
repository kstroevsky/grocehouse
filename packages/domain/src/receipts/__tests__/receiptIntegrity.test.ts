import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "../../shared/model.js";
import {
  canVerifySingleReceiptItem,
  evaluateReceiptIntegrity,
  receiptIntegrityAllowsCompletion,
  receiptIntegrityReviewLineIds,
  receiptLineApprovalState,
} from "../receiptIntegrity.js";

const basicReceipt: ReceiptDraft = {
  id: "integrity-basic",
  storeName: "Test Markt",
  purchasedAt: "2026-11-20T12:00:00.000Z",
  currency: "EUR",
  printedTotal: { minor: 300, currency: "EUR" },
  parser: { provider: "test", version: "1" },
  lines: [
    {
      id: "line-a",
      sequence: 1,
      rawText: "PRODUCT A",
      role: "stock",
      paidAmount: { minor: 250, currency: "EUR" },
    },
    {
      id: "deposit",
      sequence: 2,
      rawText: "PFAND",
      role: "deposit",
      paidAmount: { minor: 50, currency: "EUR" },
    },
  ],
};

const weightedReceipt: ReceiptDraft = {
  id: "integrity-weighted",
  storeName: "Test Markt",
  purchasedAt: "2026-11-20T12:00:00.000Z",
  currency: "EUR",
  printedTotal: { minor: 149, currency: "EUR" },
  parser: { provider: "test", version: "1" },
  lines: [
    {
      id: "weighted-apples",
      sequence: 1,
      rawText: "AEPFEL 0,426 kg x 3,49/kg",
      role: "stock",
      paidAmount: { minor: 149, currency: "EUR" },
      acquisitionQuantity: { value: 0.426, unit: "kg" },
      priceBasis: {
        kind: "mass",
        paid: { minor: 149, currency: "EUR" },
        quantity: { value: 0.426, unit: "kg" },
      },
    },
  ],
};

test("receipt integrity passes line-sum checks and marks unavailable unit-price evidence", () => {
  const checks = evaluateReceiptIntegrity(basicReceipt);
  assert.equal(checks.find((check) => check.rule === "required_presence")?.state, "pass");
  assert.equal(checks.find((check) => check.rule === "receipt_total")?.state, "pass");
  assert.equal(checks.find((check) => check.rule === "item_sum")?.state, "pass");
  assert.equal(checks.find((check) => check.rule === "quantity_unit_price")?.state, "insufficient_evidence");
});

test("receipt integrity evaluates quantity × unit-price evidence when present", () => {
  const checks = evaluateReceiptIntegrity(weightedReceipt);
  assert.equal(checks.find((check) => check.rule === "item_sum")?.state, "pass");
  assert.equal(checks.find((check) => check.rule === "quantity_unit_price")?.state, "pass");
});

test("receipt integrity reports arithmetic mismatches without inferring OCR completeness", () => {
  const draft = structuredClone(weightedReceipt);
  draft.lines[0]!.paidAmount.minor = 140;
  const checks = evaluateReceiptIntegrity(draft);
  assert.equal(checks.find((check) => check.rule === "item_sum")?.state, "fail");
  assert.equal(checks.find((check) => check.rule === "quantity_unit_price")?.state, "fail");
});

test("missing printed totals preserve the known line sum and block receipt completion", () => {
  const draft = structuredClone(basicReceipt);
  draft.printedTotal = null;

  const checks = evaluateReceiptIntegrity(draft);
  const receiptTotal = checks.find((check) => check.rule === "receipt_total");
  const itemSum = checks.find((check) => check.rule === "item_sum");

  assert.equal(receiptTotal?.state, "insufficient_evidence");
  assert.equal(itemSum?.state, "insufficient_evidence");
  assert.equal(itemSum?.evidence?.computedMinor, 300);
  assert.deepEqual(itemSum?.evidence?.includedLineIds, ["line-a", "deposit"]);
  assert.equal(receiptIntegrityAllowsCompletion(checks), false);
});

test("item sums include signed discounts and deposit returns", () => {
  const draft = structuredClone(basicReceipt);
  draft.printedTotal!.minor = 250;
  draft.lines.push(
    {
      id: "discount",
      sequence: 3,
      rawText: "Kundenrabatt",
      role: "discount",
      paidAmount: { minor: -25, currency: "EUR" },
    },
    {
      id: "deposit-return",
      sequence: 4,
      rawText: "PFAND RÜCKGABE",
      role: "deposit",
      paidAmount: { minor: -25, currency: "EUR" },
    },
  );

  const itemSum = evaluateReceiptIntegrity(draft).find((check) => check.rule === "item_sum");
  assert.equal(itemSum?.state, "pass");
  assert.equal(itemSum?.evidence?.computedMinor, 250);
});

test("item sums exclude included-tax summaries and skip unclassified lines", () => {
  const draft = structuredClone(basicReceipt);
  draft.lines.push({
    id: "vat-summary",
    sequence: 3,
    rawText: "MwSt 7%",
    role: "tax",
    paidAmount: { minor: 20, currency: "EUR" },
  });

  let itemSum = evaluateReceiptIntegrity(draft).find((check) => check.rule === "item_sum");
  assert.equal(itemSum?.state, "pass");
  assert.deepEqual(itemSum?.evidence?.excludedLineIds, ["vat-summary"]);

  draft.lines.push({
    id: "unclassified-fee",
    sequence: 4,
    rawText: "Service charge",
    role: "other",
    paidAmount: { minor: 10, currency: "EUR" },
  });
  itemSum = evaluateReceiptIntegrity(draft).find((check) => check.rule === "item_sum");
  assert.equal(itemSum?.state, "insufficient_evidence");
  assert.deepEqual(itemSum?.evidence?.unclassifiedLineIds, ["unclassified-fee"]);
});

test("item sums reject mixed currencies and fractional minor units", () => {
  const mixedCurrency = structuredClone(basicReceipt);
  mixedCurrency.lines[0]!.paidAmount.currency = "USD" as unknown as "EUR";
  const mixedCurrencyCheck = evaluateReceiptIntegrity(mixedCurrency)
    .find((check) => check.rule === "item_sum");
  assert.equal(mixedCurrencyCheck?.state, "fail");
  assert.deepEqual(mixedCurrencyCheck?.evidence?.invalidLines, [
    { lineId: "line-a", amountMinor: 250, currency: "USD" },
  ]);

  const fractionalAmount = structuredClone(basicReceipt);
  fractionalAmount.lines[0]!.paidAmount.minor = 250.5;
  const fractionalAmountCheck = evaluateReceiptIntegrity(fractionalAmount)
    .find((check) => check.rule === "item_sum");
  assert.equal(fractionalAmountCheck?.state, "fail");
});

test("quantity and unit-price checks normalize mass, volume, and piece units", () => {
  const examples = [
    { rawText: "ÄPFEL 426 g x 3,49 €/kg", amountMinor: 149 },
    { rawText: "MILCH 1,5 l x 0,99 €/l", amountMinor: 149 },
    { rawText: "BANANEN 2 x 0,79 €/Stk", amountMinor: 158 },
    { rawText: "ÄPFEL 426 g x 0,00349 €/g", amountMinor: 149 },
  ];

  for (const [index, example] of examples.entries()) {
    const draft = structuredClone(basicReceipt);
    draft.printedTotal!.minor = example.amountMinor;
    draft.lines = [{
      id: `unit-price-${index}`,
      sequence: 1,
      rawText: example.rawText,
      role: "stock",
      paidAmount: { minor: example.amountMinor, currency: "EUR" },
    }];

    const check = evaluateReceiptIntegrity(draft)
      .find((integrityCheck) => integrityCheck.rule === "quantity_unit_price");
    assert.equal(check?.state, "pass", example.rawText);
  }
});

test("quantity and unit-price checks reject incompatible dimensions and skip returns", () => {
  const incompatible = structuredClone(weightedReceipt);
  incompatible.lines[0]!.rawText = "ÄPFEL 1 kg x 1,49 €/l";
  incompatible.lines[0]!.paidAmount.minor = 149;
  const incompatibleCheck = evaluateReceiptIntegrity(incompatible)
    .find((check) => check.rule === "quantity_unit_price");
  assert.equal(incompatibleCheck?.state, "fail");
  assert.deepEqual(incompatibleCheck?.evidence?.invalidUnits, [
    { lineId: "weighted-apples", quantityUnit: "kg", priceUnit: "l" },
  ]);

  const returns = structuredClone(basicReceipt);
  returns.printedTotal!.minor = 10;
  returns.lines = [
    {
      id: "purchase",
      sequence: 1,
      rawText: "ÄPFEL 426 g x 3,49 €/kg",
      role: "stock",
      paidAmount: { minor: 149, currency: "EUR" },
    },
    {
      id: "return",
      sequence: 2,
      rawText: "ÄPFEL 426 g x 3,49 €/kg",
      role: "stock",
      paidAmount: { minor: -149, currency: "EUR" },
    },
    {
      id: "discount",
      sequence: 3,
      rawText: "ÄPFEL 426 g x 3,49 €/kg",
      role: "discount",
      paidAmount: { minor: -10, currency: "EUR" },
    },
    {
      id: "bag",
      sequence: 4,
      rawText: "Papiertasche",
      role: "bag",
      paidAmount: { minor: 20, currency: "EUR" },
    },
  ];
  const returnChecks = evaluateReceiptIntegrity(returns);
  const unitPriceCheck = returnChecks.find((check) => check.rule === "quantity_unit_price");
  assert.equal(unitPriceCheck?.state, "pass");
  assert.deepEqual(
    (unitPriceCheck?.evidence?.evaluated as Array<{ lineId: string }>).map((line) => line.lineId),
    ["purchase"],
  );
});

test("quantity and unit-price checks report incomplete line coverage", () => {
  const draft = structuredClone(weightedReceipt);
  draft.lines.push({
    id: "unpriced-stock",
    sequence: 2,
    rawText: "BROT",
    role: "stock",
    paidAmount: { minor: 100, currency: "EUR" },
  });

  const check = evaluateReceiptIntegrity(draft)
    .find((integrityCheck) => integrityCheck.rule === "quantity_unit_price");
  assert.equal(check?.state, "insufficient_evidence");
  assert.deepEqual(check?.evidence?.unverifiedLineIds, ["unpriced-stock"]);
});

test("package multipliers are not misread as quantity × unit-price evidence", () => {
  const draft = structuredClone(basicReceipt);
  draft.lines = [{
    id: "multipack",
    sequence: 1,
    rawText: "COCA-COLA 6X1,25L",
    role: "stock",
    paidAmount: { minor: 666, currency: "EUR" },
  }];
  draft.printedTotal!.minor = 666;

  const check = evaluateReceiptIntegrity(draft)
    .find((integrityCheck) => integrityCheck.rule === "quantity_unit_price");
  assert.equal(check?.state, "insufficient_evidence");
  assert.deepEqual(check?.evidence?.unverifiedLineIds, ["multipack"]);
});

test("receipt integrity routes only failed line-level arithmetic evidence to review", () => {
  const draft = structuredClone(weightedReceipt);
  draft.lines[0]!.paidAmount.minor = 140;
  const checks = evaluateReceiptIntegrity(draft);

  assert.deepEqual(receiptIntegrityReviewLineIds(checks), ["weighted-apples"]);
  assert.deepEqual(receiptIntegrityReviewLineIds([
    {
      rule: "item_sum",
      state: "fail",
      message: "Totals differ",
      evidence: { computedMinor: 140, printedTotalMinor: 149, includedLineIds: ["weighted-apples"] },
    },
  ]), []);
});

test("approval readiness keeps verified stock approvable while receipt-level discrepancy remains unresolved", () => {
  const draft = structuredClone(basicReceipt);
  const stock = draft.lines[0]!;
  stock.confidence = 0.9;
  stock.productId = "generic:product-a";
  stock.acquisitionQuantity = { value: 1, unit: "piece" };
  stock.priceBasis = { kind: "piece", paid: { ...stock.paidAmount }, pieces: 1 };
  draft.printedTotal!.minor += 10;

  const checks = evaluateReceiptIntegrity(draft);
  assert.equal(receiptIntegrityAllowsCompletion(checks), false);
  assert.equal(receiptLineApprovalState(draft, stock), "ready");
  assert.equal(receiptLineApprovalState(draft, draft.lines[1]!), "unresolved_evidence");
});

test("approval readiness distinguishes review failures from missing stock evidence", () => {
  const draft = structuredClone(basicReceipt);
  const stock = draft.lines[0]!;
  stock.confidence = 0.2;
  assert.equal(receiptLineApprovalState(draft, stock), "requires_review");

  stock.confidence = 1;
  assert.equal(receiptLineApprovalState(draft, stock), "unresolved_evidence");

  stock.productId = "generic:product-a";
  stock.acquisitionQuantity = { value: 1, unit: "piece" };
  stock.priceBasis = { kind: "piece", paid: { ...stock.paidAmount }, pieces: 1 };
  assert.equal(receiptLineApprovalState(draft, stock), "ready");
  assert.equal(receiptIntegrityAllowsCompletion(evaluateReceiptIntegrity(draft)), true);
});

test("item sums detect aggregate overflow without rounding minor units", () => {
  const draft = structuredClone(basicReceipt);
  draft.lines = [
    { id: "large-a", sequence: 1, rawText: "A", role: "stock", paidAmount: { minor: Number.MAX_SAFE_INTEGER, currency: "EUR" } },
    { id: "large-b", sequence: 2, rawText: "B", role: "stock", paidAmount: { minor: Number.MAX_SAFE_INTEGER, currency: "EUR" } },
  ];
  draft.printedTotal!.minor = Number.MAX_SAFE_INTEGER;

  const check = evaluateReceiptIntegrity(draft).find((integrityCheck) => integrityCheck.rule === "item_sum");
  assert.equal(check?.state, "fail");
  assert.equal(check?.evidence?.computedMinorExact, (BigInt(Number.MAX_SAFE_INTEGER) * 2n).toString());
});

test("column review holds non-stock amounts and does not infer a stock quantity from a saved price", () => {
  const draft = structuredClone(basicReceipt);
  const [stock, deposit] = [draft.lines[0]!, draft.lines[1]!];
  assert.equal(receiptLineApprovalState(draft, deposit), "ready");
  draft.parser = { provider: "android-mlkit-latin", version: "android-column-review-v7" };
  assert.equal(receiptLineApprovalState(draft, deposit), "requires_review");
  deposit.confidence = 0.99;
  assert.equal(receiptLineApprovalState(draft, deposit), "requires_review");
  deposit.confidence = 1;
  assert.equal(receiptLineApprovalState(draft, deposit), "ready");
  stock.confidence = 1;
  stock.productId = "generic:product-a";
  stock.priceBasis = { kind: "line", paid: stock.paidAmount };
  assert.equal(receiptLineApprovalState(draft, stock), "unresolved_evidence");
  stock.acquisitionQuantity = { value: 1, unit: "piece" };
  assert.equal(receiptLineApprovalState(draft, stock), "ready");
});

test("one-item review is limited to positive unmeasured pending Android stock with an unknown count", () => {
  const version = "android-column-review-v7";
  const stock = basicReceipt.lines[0]!;
  const pending = { ...stock, confidence: 0.2, priceBasis: { kind: "line" as const, paid: stock.paidAmount } };
  assert.equal(canVerifySingleReceiptItem(version, pending), true);
  assert.equal(canVerifySingleReceiptItem("android-role-review-v8", pending), true);
  assert.equal(canVerifySingleReceiptItem("android-tilted-review-v9", pending), true);
  assert.equal(canVerifySingleReceiptItem("manual-entry", pending), false);
  const excluded: Partial<typeof stock>[] = [
    { role: "other" }, { role: "deposit" }, { confidence: 1 }, { confirmationState: "confirmed" },
    { priceBasis: undefined }, { paidAmount: { currency: "EUR", minor: 0 } },
    { packageQuantity: { value: 500, unit: "g" } }, { explicitCount: 2 },
    { acquisitionQuantity: { value: 1, unit: "piece" } }, { rawText: "Käse / kg" },
    { rawText: "Lose Ware" }, { rawText: "Angebot 2x" },
  ];
  for (const fields of excluded) assert.equal(canVerifySingleReceiptItem(version, { ...pending, ...fields }), false);
});
