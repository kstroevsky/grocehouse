import assert from "node:assert/strict";
import test from "node:test";
import { localPurchaseDateTime, parseLocalPurchaseDateTime } from "../purchaseDateTime";

test("local purchase dates round-trip through UTC and reject impossible dates", () => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = "Europe/Berlin";
  try {
    assert.equal(localPurchaseDateTime(new Date("2026-07-14T20:45:00.000Z")), "2026-07-14 22:45");
    assert.equal(parseLocalPurchaseDateTime("2026-07-14 22:45"), "2026-07-14T20:45:00.000Z");
    assert.equal(parseLocalPurchaseDateTime("2026-03-29 03:30"), "2026-03-29T01:30:00.000Z");
    assert.equal(parseLocalPurchaseDateTime("2026-10-25 02:30"), "2026-10-25T00:30:00.000Z");
    for (const invalid of ["", "2026-02-29 09:00", "2026-02-30 09:00", "2026-03-29 02:30", "2026-07-14 24:00", "2026-07-14 22:60", "2026-07-14", "2026-07-14T22:45"]) {
      assert.equal(parseLocalPurchaseDateTime(invalid), undefined, invalid);
    }
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});
