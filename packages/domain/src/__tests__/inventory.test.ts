import test from "node:test";
import assert from "node:assert/strict";
import { kitchenDay, needsDateCheck } from "../inventory.js";

test("Berlin calendar days cross midnight and daylight saving independently of host time", () => {
  assert.equal(kitchenDay(new Date("2026-12-31T23:01Z")), "2027-01-01");
  assert.equal(kitchenDay(new Date("2026-03-28T22:30Z"), 1), "2026-03-29");
  assert.equal(kitchenDay(new Date("2026-10-24T22:30Z"), 1), "2026-10-26");
});

test("a later assessment can clear an opening estimate but cannot identify a printed label", () => {
  const item = { effectiveExpiry: { date: "2026-05-01", basis: ["opened_shelf_life"] } };
  assert.equal(needsDateCheck(item, "2026-05-01"), false);
  assert.equal(needsDateCheck(item, "2026-05-02"), true);
  const checked = { ...item, freshnessAssessment: { assessment: "fresh", assessedAt: "2026-05-01T22:30Z" } };
  assert.equal(needsDateCheck(checked, "2026-05-02"), false);
  assert.equal(needsDateCheck({ ...checked, printedExpiry: { date: "2026-05-02" } }, "2026-05-03"), true);
});
