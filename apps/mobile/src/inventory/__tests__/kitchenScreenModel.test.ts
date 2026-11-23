import assert from "node:assert/strict";
import test from "node:test";
import {
  calendarDateLabel,
  correctionInputState,
  expiryBasisLabel,
  expiryInputState,
  freshnessLabel,
  isCalendarDate,
  kitchenRecoveryAction,
  reviewedStocktakeCount,
  runtimeStatus,
} from "../kitchenScreenModel";

test("correction input preserves fallback, comma decimals, and submit rules", () => {
  assert.deepEqual(correctionInputState(undefined, 3), {
    value: "3",
    correctedRemaining: 3,
    valid: true,
    canSubmit: false,
  });
  assert.deepEqual(correctionInputState(" 1,5 ", 3), {
    value: " 1,5 ",
    correctedRemaining: 1.5,
    valid: true,
    canSubmit: true,
  });
  assert.equal(correctionInputState("", 3).valid, false);
  assert.equal(correctionInputState("-1", 3).valid, false);
  assert.equal(correctionInputState("abc", 3).valid, false);
});

test("calendar-date validation remains strict and expiry input trims before validation", () => {
  assert.equal(isCalendarDate("2024-02-29"), true);
  assert.equal(isCalendarDate("2026-02-29"), false);
  assert.equal(isCalendarDate("2026-2-03"), false);
  assert.equal(isCalendarDate("2026-11-31"), false);
  assert.equal(expiryInputState(" 2026-11-22 ").valid, true);
  assert.deepEqual(expiryInputState(undefined), { value: "", valid: false });
  assert.equal(calendarDateLabel("2026-11-22"), "22.11.2026");
});

test("expiry and freshness labels preserve Kitchen wording", () => {
  assert.equal(expiryBasisLabel(["printed_expiry"]), "printed date");
  assert.equal(
    expiryBasisLabel(["printed_expiry", "opened_shelf_life"]),
    "printed date + opened shelf life",
  );
  assert.equal(freshnessLabel("fresh"), "Fresh");
  assert.equal(freshnessLabel("use_soon"), "Use soon");
  assert.equal(freshnessLabel("spoiled"), "Spoiled");
});

test("stocktake progress counts every reviewed state", () => {
  assert.equal(reviewedStocktakeCount([
    { state: "unseen" },
    { state: "counted" },
    { state: "skipped" },
  ]), 2);
});

test("failed-change recovery selects the same Kitchen action", () => {
  assert.equal(kitchenRecoveryAction("confirm_purchase", false), "receipt-confirmation");
  assert.equal(kitchenRecoveryAction("stocktake_apply", true), "stocktake");
  assert.equal(kitchenRecoveryAction("stocktake_apply", false), "discard");
  assert.equal(kitchenRecoveryAction("consume", true), "discard");
});

test("runtime status preserves queued and failed wording", () => {
  assert.equal(runtimeStatus("7", 2, 0), "SQLite v7 · 2 queued");
  assert.equal(
    runtimeStatus("7", 2, 1),
    "SQLite v7 · 2 queued · 1 failed · review required",
  );
});
