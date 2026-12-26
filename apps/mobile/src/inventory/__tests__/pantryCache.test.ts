import assert from "node:assert/strict";
import test from "node:test";
import type { PantryItem } from "../../api";
import { payloadDigest, serializeOutboxPayload, type OutboxRecord } from "../../offline/outbox";
import { parseCachedPantryItem, projectPendingPantryMutations, projectPendingStockActions } from "../pantryCache";

const apple: PantryItem = {
  lotId: "lot-apple",
  productId: "product-apple",
  displayName: "Apple",
  remaining: 5,
  acquired: 5,
  unit: "piece",
  purchaseLineId: "line-apple",
  storeName: "Penny",
  purchasedAt: "2026-11-20T10:00:00.000Z",
  paidMinor: 199,
};

function row(args: {
  operationId: string;
  kind?: string;
  payload?: unknown;
  state?: OutboxRecord["state"];
}): OutboxRecord {
  const serialized = serializeOutboxPayload(args.payload ?? {
    lotId: apple.lotId,
    kind: args.kind ?? "consume",
    quantity: 1,
    unit: apple.unit,
  });
  return {
    operation_id: args.operationId,
    kind: args.kind ?? "consume",
    payload_json: serialized.payloadJson,
    payload_hash: serialized.payloadHash,
    event_at: "2026-11-21T08:00:00.000Z",
    state: args.state ?? "pending",
    attempts: 0,
    last_error: null,
  };
}

test("cached pantry rows preserve the full lot record", () => {
  assert.deepEqual(parseCachedPantryItem(JSON.stringify(apple)), apple);
  const prepared: PantryItem = {
    lotId: "lot-prepared",
    productId: "product-prepared",
    displayName: "Prepared soup",
    remaining: 3,
    acquired: 4,
    unit: "piece",
  };
  assert.deepEqual(parseCachedPantryItem(JSON.stringify(prepared)), prepared);
  assert.equal(parseCachedPantryItem(JSON.stringify({ ...prepared, storeName: "Impossible partial origin" })), null);
  const freshnessApple: PantryItem = {
    ...apple,
    openedAt: "2026-11-21T08:00:00.000Z",
    printedExpiry: {
      date: "2026-11-30",
      source: "package_print",
      observedAt: "2026-11-21T08:00:00.000Z",
    },
    openedShelfLife: {
      days: 5,
      provider: "manual-catalog",
      fetchedAt: "2026-11-20T08:00:00.000Z",
    },
    effectiveExpiry: {
      date: "2026-11-26",
      basis: ["opened_shelf_life"],
    },
    freshnessAssessment: {
      assessment: "use_soon",
      note: "Softer than yesterday",
      assessedAt: "2026-11-22T08:00:00.000Z",
    },
  };
  assert.deepEqual(parseCachedPantryItem(JSON.stringify(freshnessApple)), freshnessApple);
  assert.equal(parseCachedPantryItem(JSON.stringify({ ...apple, openedAt: 123 })), null);
  assert.equal(parseCachedPantryItem(JSON.stringify({ ...apple, effectiveExpiry: { date: "2026-11-26", basis: ["guess"] } })), null);
  assert.equal(parseCachedPantryItem(JSON.stringify({ ...apple, openedShelfLife: { days: 0, provider: "x", fetchedAt: "now" } })), null);
  assert.equal(parseCachedPantryItem('{"lotId":"broken"}'), null);
  assert.equal(parseCachedPantryItem("not-json"), null);
});

test("pending stock actions project on top of the cached snapshot in queue order", () => {
  const projected = projectPendingStockActions([apple], [
    row({ operationId: "consume-1", payload: { lotId: apple.lotId, kind: "consume", quantity: 2, unit: "piece" } }),
    row({ operationId: "discard-1", kind: "discard", payload: { lotId: apple.lotId, kind: "discard", quantity: 1, unit: "piece" } }),
  ]);
  assert.equal(projected.length, 1);
  assert.equal(projected[0]?.remaining, 2);
  assert.equal(apple.remaining, 5);
});

test("stale stock-action preconditions do not change the optimistic pantry projection", () => {
  const projected = projectPendingStockActions([apple], [
    row({
      operationId: "consume-stale",
      payload: { lotId: apple.lotId, kind: "consume", expectedRemaining: 4, quantity: 1, unit: "piece" },
    }),
    row({
      operationId: "consume-current",
      payload: { lotId: apple.lotId, kind: "consume", expectedRemaining: 5, quantity: 2, unit: "piece" },
    }),
  ]);
  assert.equal(projected[0]?.remaining, 3);
});

test("pending corrections replace the projected quantity only when their expected quantity matches", () => {
  const projected = projectPendingStockActions([apple], [
    row({ operationId: "consume-1", payload: { lotId: apple.lotId, kind: "consume", quantity: 1, unit: "piece" } }),
    row({
      operationId: "correction-1",
      kind: "correction",
      payload: { lotId: apple.lotId, expectedRemaining: 4, correctedRemaining: 7, unit: "piece" },
    }),
  ]);
  assert.equal(projected[0]?.remaining, 7);

  const stale = projectPendingStockActions([apple], [
    row({ operationId: "consume-2", payload: { lotId: apple.lotId, kind: "consume", quantity: 1, unit: "piece" } }),
    row({
      operationId: "correction-stale",
      kind: "correction",
      payload: { lotId: apple.lotId, expectedRemaining: 5, correctedRemaining: 9, unit: "piece" },
    }),
  ]);
  assert.equal(stale[0]?.remaining, 4);
});

test("queued corrections stay ordered even when an intermediate correction temporarily depletes the lot", () => {
  const projected = projectPendingStockActions([apple], [
    row({
      operationId: "correction-zero",
      kind: "correction",
      payload: { lotId: apple.lotId, expectedRemaining: 5, correctedRemaining: 0, unit: "piece" },
    }),
    row({
      operationId: "correction-restore",
      kind: "correction",
      payload: { lotId: apple.lotId, expectedRemaining: 0, correctedRemaining: 2, unit: "piece" },
    }),
  ]);
  assert.equal(projected[0]?.remaining, 2);
});

test("depleted lots disappear from the projected offline pantry", () => {
  assert.deepEqual(projectPendingStockActions([apple], [
    row({ operationId: "consume-all", payload: { lotId: apple.lotId, kind: "consume", quantity: 5, unit: "piece" } }),
  ]), []);
});

test("failed, unrelated, mismatched, and corrupted operations do not alter the cached pantry", () => {
  const corrupted = row({ operationId: "corrupted" });
  corrupted.payload_hash = payloadDigest(`${corrupted.payload_json}changed`);
  const projected = projectPendingStockActions([apple], [
    row({ operationId: "failed", state: "failed" }),
    row({ operationId: "confirm", kind: "confirm_purchase", payload: { draftId: "draft-1" } }),
    row({ operationId: "wrong-unit", payload: { lotId: apple.lotId, quantity: 2, unit: "g" } }),
    corrupted,
  ]);
  assert.deepEqual(projected, [apple]);
});

test("pending freshness mutations project from cached evidence in queue order", () => {
  const cached: PantryItem = {
    ...apple,
    openedShelfLife: {
      days: 5,
      provider: "manual-catalog",
      fetchedAt: "2026-11-20T08:00:00.000Z",
    },
  };
  const projected = projectPendingPantryMutations([cached], [
    row({ operationId: "open-1", kind: "open_lot", payload: { lotId: apple.lotId } }),
    row({
      operationId: "expiry-1",
      kind: "printed_expiry",
      payload: { lotId: apple.lotId, date: "2026-11-24", source: "manual_entry" },
    }),
    row({
      operationId: "freshness-1",
      kind: "freshness_assessment",
      payload: { lotId: apple.lotId, assessment: "use_soon", note: "softening" },
    }),
  ]);

  assert.deepEqual(projected[0], {
    ...cached,
    openedAt: "2026-11-21T08:00:00.000Z",
    printedExpiry: {
      date: "2026-11-24",
      source: "manual_entry",
      observedAt: "2026-11-21T08:00:00.000Z",
    },
    effectiveExpiry: {
      date: "2026-11-24",
      basis: ["printed_expiry"],
    },
    freshnessAssessment: {
      assessment: "use_soon",
      note: "softening",
      assessedAt: "2026-11-21T08:00:00.000Z",
    },
  });
  assert.equal(cached.openedAt, undefined);
});

test("failed and corrupted freshness mutations do not alter the cached pantry", () => {
  const corrupted = row({ operationId: "freshness-corrupt", kind: "freshness_assessment", payload: {
    lotId: apple.lotId,
    assessment: "spoiled",
  } });
  corrupted.payload_hash = payloadDigest(`${corrupted.payload_json}changed`);

  assert.deepEqual(projectPendingPantryMutations([apple], [
    row({ operationId: "open-failed", kind: "open_lot", payload: { lotId: apple.lotId }, state: "failed" }),
    corrupted,
  ]), [apple]);
});

test("pending relocation projects location without changing lot quantity or purchase evidence", () => {
  const original = { ...apple, location: null };
  const first = row({ operationId: "relocate-pending-01", kind: "relocate_lot", payload: {
    lotId: original.lotId, expectedRemaining: original.remaining,
    expectedLocation: null, location: "fridge",
  } });
  const second = row({ operationId: "relocate-pending-02", kind: "relocate_lot", payload: {
    lotId: original.lotId, expectedRemaining: original.remaining,
    expectedLocation: "fridge", location: "freezer",
  } });
  assert.deepEqual(projectPendingStockActions([original], [first, second]), [{ ...original, location: "freezer" }]);
  assert.deepEqual(projectPendingStockActions([original], [
    row({ operationId: "relocate-failed-01", kind: "relocate_lot", state: "failed", payload: {
      lotId: original.lotId, expectedRemaining: 5, expectedLocation: null, location: "fridge",
    } }),
  ]), [original]);
  const tampered = { ...first, payload_hash: payloadDigest(`${first.payload_json}tampered`) };
  assert.deepEqual(projectPendingStockActions([original], [tampered]), [original]);
  assert.deepEqual(projectPendingStockActions([original], [row({ operationId: "relocate-stale-01", kind: "relocate_lot", payload: {
    lotId: original.lotId, expectedRemaining: 4, expectedLocation: null, location: "fridge",
  } })]), [original]);
  assert.deepEqual(parseCachedPantryItem(JSON.stringify({ ...original, location: "fridge" })), { ...original, location: "fridge" });
  assert.equal(parseCachedPantryItem(JSON.stringify({ ...original, location: 42 })), null);
});

test("a pending label review does not erase the confirmed use-by date", () => {
  const cached = { ...apple, printedExpiry: { date: "2020-01-01", source: "package_print",
    labelType: "use_by" as const, revision: 1, observedAt: "2019-12-01T10:00:00Z" } };
  assert.deepEqual(parseCachedPantryItem(JSON.stringify(cached)), cached);
  const review = { lotId: apple.lotId, date: "2030-01-01", labelType: "best_before",
    expected: { revision: 1, date: "2020-01-01" } };
  const [projected] = projectPendingPantryMutations([cached], [
    row({ operationId: "label-review", kind: "printed_label", payload: review }),
  ]);
  assert.deepEqual(projected?.printedExpiry, cached.printedExpiry);
  assert.deepEqual(projected?.pendingLabel, { date: review.date, labelType: review.labelType });
  assert.equal(parseCachedPantryItem(JSON.stringify({ ...cached,
    printedExpiry: { ...cached.printedExpiry, labelType: "guessed" } })), null);
});
