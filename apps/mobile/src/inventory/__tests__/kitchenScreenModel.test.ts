import assert from "node:assert/strict";
import test from "node:test";
import {
  calendarDateLabel,
  correctionInputState,
  consumptionInputState,
  expiryBasisLabel,
  expiryInputState,
  freshnessLabel,
  isCalendarDate,
  kitchenRecoveryAction,
  localCalendarDate,
  matchingPantryLots,
  pantryExpiryCountdown,
  pantryLotsByExpiry,
  pantryNeedsAttention,
  pantryPriorityDate,
  pantryProductGroups,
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

test("exact consumption input requires positive compatible amounts within selected lot", () => {
  assert.deepEqual(consumptionInputState(" 1,5 ", 3), {
    value: " 1,5 ", amount: 1.5, canSubmit: true, showError: false,
  });
  assert.equal(consumptionInputState(".25", 1).canSubmit, true);
  for (const invalid of ["", "0", "-1", "3.01", "1e0", "NaN", "1,2.3", "Infinity", "abc"]) {
    const state = consumptionInputState(invalid, 3);
    assert.equal(state.canSubmit, false, invalid);
    assert.equal(state.showError, invalid.trim().length > 0, invalid);
  }
  assert.equal(consumptionInputState("3", 3).canSubmit, true);
});

test("pantry groups exact product identity and keeps incompatible units separate", () => {
  const lot = (lotId: string, productId: string, remaining: number, unit: "piece" | "g") => ({
    lotId, productId, displayName: "Coffee", acquired: remaining, remaining, unit,
  });
  const pantry = [lot("a", "one", 3, "piece"), lot("b", "one", 200, "g"),
    lot("c", "one", 2, "piece"), lot("d", "two", 9, "piece")];
  assert.deepEqual(pantryProductGroups(pantry), [
    { productId: "one", displayName: "Coffee", lotCount: 3,
      totals: [{ unit: "piece", remaining: 5 }, { unit: "g", remaining: 200 }] },
    { productId: "two", displayName: "Coffee", lotCount: 1,
      totals: [{ unit: "piece", remaining: 9 }] },
  ]);
  assert.equal(pantry[0].remaining, 3);
  assert.deepEqual(matchingPantryLots(pantry, " COFFEE ", "one").map((item) => item.lotId), ["a", "b", "c"]);
  assert.deepEqual(matchingPantryLots(pantry, "coffee", "missing"), []);
  assert.deepEqual(matchingPantryLots([
    { ...pantry[0], storeName: "München Markt" }, pantry[1],
  ], "  MÜNCHEN ", null).map((item) => item.lotId), ["a"]);
  const stored = [
    { ...pantry[0], location: "Fridge" }, { ...pantry[1], location: "fridge" },
    { ...pantry[2], location: null }, pantry[3],
  ];
  assert.deepEqual(matchingPantryLots(stored, "", null, { location: "Fridge" }).map((item) => item.lotId), ["a"]);
  assert.deepEqual(matchingPantryLots(stored, "coffee", "one", { location: null }).map((item) => item.lotId), ["c"]);
  assert.deepEqual(matchingPantryLots(stored, "", null, { location: null }).map((item) => item.lotId), ["c", "d"]);
  assert.deepEqual(matchingPantryLots(stored, "", null, { location: "freezer" }), []);
});

test("pantry attention and expiry ordering use source dates without changing input lots", () => {
  const lot = (lotId: string, expiry?: string) => ({
    lotId, productId: lotId, displayName: lotId, acquired: 1, remaining: 1,
    unit: "piece" as const,
    ...(expiry ? { effectiveExpiry: { date: expiry, basis: ["printed_expiry" as const] } } : {}),
  });
  const pantry = [lot("undated"), lot("late", "2026-12-22"), lot("expired", "2026-12-11"),
    lot("soon", "2026-12-19"), lot("same", "2026-12-19")];
  assert.deepEqual(pantryLotsByExpiry(pantry).map((item) => item.lotId),
    ["expired", "soon", "same", "late", "undated"]);
  assert.deepEqual(pantry.map((item) => item.lotId), ["undated", "late", "expired", "soon", "same"]);
  assert.equal(pantryPriorityDate({ ...pantry[0], printedExpiry: {
    date: "2026-12-18", source: "manual", observedAt: "2026-12-12T10:00:00Z",
  } }), "2026-12-18");
  assert.equal(pantryNeedsAttention(pantry[0], "2026-12-12"), false);
  assert.equal(pantryNeedsAttention(pantry[1], "2026-12-12"), false);
  assert.equal(pantryNeedsAttention(pantry[2], "2026-12-12"), true);
  assert.equal(pantryNeedsAttention(pantry[3], "2026-12-12"), true);
  assert.equal(pantryNeedsAttention({ ...pantry[0], printedExpiry: {
    date: "2026-12-19", source: "manual", observedAt: "2026-12-12T10:00:00Z",
  } }, "2026-12-12"), true);
  assert.equal(pantryNeedsAttention(lot("leap", "2028-03-07"), "2028-02-29"), true);
  assert.equal(pantryNeedsAttention(lot("after-leap", "2028-03-08"), "2028-02-29"), false);
  assert.equal(pantryNeedsAttention({ ...pantry[0], freshnessAssessment: {
    assessment: "spoiled", assessedAt: "2026-12-12T10:00:00Z",
  } }, "2026-12-12"), true);
  assert.equal(pantryNeedsAttention({ ...pantry[0], freshnessAssessment: {
    assessment: "use_soon", assessedAt: "2026-12-12T10:00:00Z",
  } }, "2026-12-12"), true);
});

test("pantry date proximity is calendar-day accurate and avoids declaring food spoiled", () => {
  const lot = (date: string) => ({
    lotId: "lot", productId: "product", displayName: "Milk", remaining: 1, acquired: 1,
    unit: "piece" as const, effectiveExpiry: { date, basis: ["printed_expiry" as const] },
  });
  assert.equal(pantryExpiryCountdown(lot("2027-03-26"), "2027-03-27"), "Date passed 1 day ago");
  assert.equal(pantryExpiryCountdown(lot("2027-03-25"), "2027-03-27"), "Date passed 2 days ago");
  assert.equal(pantryExpiryCountdown(lot("2027-03-27"), "2027-03-27"), "Date is today");
  assert.equal(pantryExpiryCountdown(lot("2027-03-28"), "2027-03-27"), "Date is tomorrow");
  assert.equal(pantryExpiryCountdown(lot("2027-03-29"), "2027-03-27"), "Date in 2 days");
  assert.equal(pantryExpiryCountdown(lot("2027-04-03"), "2027-03-27"), "Date in 7 days");
  assert.equal(pantryExpiryCountdown(lot("2027-04-04"), "2027-03-27"), null);
  assert.equal(pantryExpiryCountdown(lot("2028-03-01"), "2028-02-29"), "Date is tomorrow");
  assert.equal(pantryExpiryCountdown(lot("invalid"), "2027-03-27"), null);
  assert.equal(pantryExpiryCountdown(lot("2027-03-27"), "invalid"), null);
  assert.equal(pantryExpiryCountdown({ ...lot("2027-04-04"), effectiveExpiry: undefined }, "2027-03-27"), null);
  assert.equal(pantryExpiryCountdown({ ...lot("2027-04-04"), effectiveExpiry: undefined,
    printedExpiry: { date: "2027-03-28", source: "manual", observedAt: "2027-03-27T10:00:00Z" },
  }, "2027-03-27"), "Date is tomorrow");
});

test("local calendar dates preserve month and year boundaries", () => {
  assert.equal(localCalendarDate(new Date(2026, 11, 31, 23, 59)), "2026-12-31");
  assert.equal(localCalendarDate(new Date(2027, 0, 1, 0, 1)), "2027-01-01");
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
