import assert from "node:assert/strict";
import test from "node:test";
import { confirmPurchase, createLedger, reconcileReceipt } from "@groceries/domain";
import { edekaReceipt, kauflandReceipt, scenarioFixtures, weightedReceipt } from "../receipts.js";

for (const fixture of [edekaReceipt, kauflandReceipt, weightedReceipt]) {
  test(`${fixture.storeName} fixture reconciles`, () => {
    assert.equal(reconcileReceipt(fixture).balanced, true);
  });
}

test("verified EDEKA fixture yields seven stock-bearing purchase movements", () => {
  const result = confirmPurchase({ operationId: "fixture-edeka-confirm-0001", draft: edekaReceipt }, createLedger());
  assert.equal(result.movements.length, 7);
  assert.equal(result.prices.length, 7);
});

test("verified Kaufland fixture preserves 26 distinct product lines", () => {
  const result = confirmPurchase({ operationId: "fixture-kaufland-confirm-0001", draft: kauflandReceipt }, createLedger());
  assert.equal(result.movements.length, 26);
  assert.equal(new Set(result.purchase.lines.filter((line) => line.role === "stock").map((line) => line.sourceLineId)).size, 26);
});

test("duplicate scenario uses a stable operation id", () => {
  assert.equal(scenarioFixtures.duplicate.attempts, 2);
  assert.match(scenarioFixtures.duplicate.operationId, /duplicate/);
});
