import assert from "node:assert/strict";
import test from "node:test";
import type { PriceHistoryItem, PurchaseDetail, PurchaseLineDetail } from "../../api";
import { priceSourceCheck, purchaseTotalCheck } from "../historyChecks";

const price: PriceHistoryItem = {
  id: "p", purchaseId: "purchase", purchaseLineId: "line", storeName: "Market", productId: "beans",
  displayName: "Beans", rawText: "BEANS", observedAt: "2026-12-01T10:00:00Z", paidMinor: 125, currency: "EUR",
  basis: { kind: "piece", paid: { minor: 125, currency: "EUR" }, pieces: 2 },
};
const line: PurchaseLineDetail = {
  id: "line", sourceCandidateId: "candidate", sequence: 1, rawText: "BEANS", role: "stock", paidMinor: 125,
  currency: "EUR", productId: "beans", priceBasis: price.basis,
};
function detail(lines: PurchaseLineDetail[]): PurchaseDetail {
  return {
    purchase: { id: "purchase", receiptDraftId: "draft", storeName: "Market", purchasedAt: price.observedAt,
      currency: "EUR", printedTotalMinor: 125, lineCount: lines.length },
    lines,
  };
}

test("unclassified or duplicated evidence cannot be presented as a balanced purchase", () => {
  const zero = { ...line, paidMinor: 0 };
  for (const lines of [
    [line, zero], [line, { ...zero, id: "other-line" }], [{ ...line, role: "other" }],
    [{ ...line, role: "unknown-role" }], [{ ...line, currency: "USD" as "EUR" }],
    [{ ...line, paidMinor: Number.MAX_SAFE_INTEGER + 1 }], [{ ...line, role: "tax" }],
  ]) assert.match(purchaseTotalCheck(detail(lines)), /Not enough/);
  const partial = detail([line]);
  partial.purchase.lineCount++;
  assert.match(purchaseTotalCheck(partial), /Not enough/);
  assert.match(purchaseTotalCheck(detail([{ ...line, paidMinor: 150 }])), /0,25.*above/);
});

test("matching paid amounts alone cannot verify a price source", () => {
  assert.match(priceSourceCheck(price, detail([line]), line), /match the saved line/);
  assert.match(priceSourceCheck(price, detail([line, line]), line), /Could not verify/);
  assert.match(priceSourceCheck({ ...price, purchaseId: "elsewhere" }, detail([line]), line), /Could not verify/);
  for (const change of [{ productId: "other" }, { id: "other" }, { role: "discount" }, { paidMinor: 0 },
    { priceBasis: undefined }, { priceBasis: { ...price.basis, paid: { minor: 126, currency: "EUR" as const } } }]) {
    const changed = { ...line, ...change };
    assert.doesNotMatch(priceSourceCheck(price, detail([changed]), changed), /^Product, paid amount/);
  }
});
