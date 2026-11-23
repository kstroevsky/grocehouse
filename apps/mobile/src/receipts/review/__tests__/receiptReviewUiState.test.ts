import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptLineCandidate } from "@groceries/domain";
import type { ProductOption, ReviewDraft } from "../../../api";
import {
  nextReceiptReviewMatchState,
  receiptReviewProductOptions,
} from "../receiptReviewUiState";

function line(overrides: Partial<ReceiptLineCandidate>): ReceiptLineCandidate {
  return {
    id: overrides.id ?? "line-1",
    sequence: overrides.sequence ?? 1,
    rawText: overrides.rawText ?? "Milk 1L",
    role: overrides.role ?? "stock",
    paidAmount: overrides.paidAmount ?? { minor: 199, currency: "EUR" },
    ...overrides,
  };
}

function draft(lines: ReceiptLineCandidate[]): ReviewDraft {
  return {
    id: "draft-1",
    storeName: "Store",
    purchasedAt: "2026-11-22T12:00:00.000Z",
    currency: "EUR",
    printedTotal: { minor: 499, currency: "EUR" },
    parser: { provider: "fixture", version: "1" },
    lines,
    integrityChecks: [],
    status: "review",
    reviewRevision: 1,
    productMatchRevision: 1,
  };
}

test("receipt review product options preserve household products and add resolved stock products from the draft", () => {
  const products: ProductOption[] = [
    { id: "product-existing", kind: "generic", displayName: "Existing" },
  ];
  const options = receiptReviewProductOptions(products, draft([
    line({ id: "line-existing", productId: "product-existing", rawText: "Existing label" }),
    line({ id: "line-new", productId: "product-new", rawText: "New milk" }),
    line({ id: "line-unresolved", productId: "ocr:unknown", rawText: "Unknown" }),
    line({ id: "line-fee", role: "bag", productId: "product-fee", rawText: "Bag fee" }),
  ]));

  assert.deepEqual(options, [
    products[0],
    { id: "product-new", kind: "packaged", displayName: "New milk" },
  ]);
});

test("receipt review product options do not duplicate a resolved draft product", () => {
  const options = receiptReviewProductOptions([], draft([
    line({ id: "line-1", productId: "product-new", rawText: "First label" }),
    line({ id: "line-2", productId: "product-new", rawText: "Second label" }),
  ]));

  assert.deepEqual(options, [
    { id: "product-new", kind: "packaged", displayName: "First label" },
  ]);
});

test("toggling receipt product matching clears search and closes the active line when selected again", () => {
  assert.deepEqual(nextReceiptReviewMatchState(null, "line-1"), {
    matchingLineId: "line-1",
    productSearch: "",
  });
  assert.deepEqual(nextReceiptReviewMatchState("line-1", "line-1"), {
    matchingLineId: null,
    productSearch: "",
  });
  assert.deepEqual(nextReceiptReviewMatchState("line-1", "line-2"), {
    matchingLineId: "line-2",
    productSearch: "",
  });
});
