import assert from "node:assert/strict";
import test from "node:test";
import { reconstructAndroidPriceColumn } from "../androidPriceColumn.js";
import type { NativeReceiptOcrResult } from "../receiptOcr.js";

function receipt(): NativeReceiptOcrResult {
  const box = (text: string, top: number, left = 100) => ({
    id: `${top}-${left}`, text, confidence: 1, elements: [],
    bounds: { left, top, right: left + 100, bottom: top + 36 },
  });
  return {
    imageWidth: 1000, imageHeight: 1000, coordinateSystem: "mlkit-image-pixels", rotationDegrees: 0,
    lines: [
      box("EUR", 100, 750),
      box("Aa", 200), box("1,00", 200, 750),
      box("Bb", 300), box("1,00", 300, 750),
      box("Cc", 400), box("1,00", 400, 750),
      box("Summe", 500), box("3,00", 500, 750),
      box("Euro", 550), box("4,00", 550, 750),
      box("Rückgeld", 600), box("1,00", 600, 750),
      box("Steuer %", 650), box("A 19,00%", 700),
    ],
  };
}

test("v4 requires a reconciled cash footer before accepting tax summaries", () => {
  const source = receipt();
  assert.equal(reconstructAndroidPriceColumn(source, 3)?.reviewable, false);
  assert.equal(reconstructAndroidPriceColumn(source, 4)?.reviewable, true);
  for (const [index, text] of [[10, "4,01"], [12, "0,99"], [13, "Other"], [14, "A 19,00"]] as const) {
    const changed = receipt();
    changed.lines[index]!.text = text;
    assert.equal(reconstructAndroidPriceColumn(changed, 4)?.reviewable, false);
  }
});

test("one amount cannot stand for both the sum and cash paid on a zero-change receipt", () => {
  const source = receipt();
  const marker = source.lines[9]!.bounds!;
  marker.top = 510;
  marker.bottom = 546;
  source.lines[12]!.text = "0,00";
  source.lines.splice(10, 1);
  assert.equal(reconstructAndroidPriceColumn(source, 4)?.reviewable, false);
});

test("v6 derives a piece calculation only from aligned tokens and keeps the original evidence", () => {
  const source = receipt();
  const bounds = { left: 140, top: 245, right: 410, bottom: 279 };
  const formula = {
    id: "pieces", bounds, text: "2 Stk x 0, 50", confidence: 1,
    elements: ["2", "Stk", "x", "0,", "50"].map((text, i) => ({
      id: "piece-" + i, text, confidence: 1, bounds: { ...bounds, left: 140 + i * 54, right: 184 + i * 54 },
    })),
  };
  source.lines.push(formula);
  const original = structuredClone(source);
  assert.equal(reconstructAndroidPriceColumn(source, 5)?.reviewable, false);
  const column = reconstructAndroidPriceColumn(source, 6);
  assert.equal(column?.reviewable, true);
  assert.deepEqual(column?.result.observations.filter(o => o.pieceContinuation).map(o => o.text), ["2 * 0,50"]);
  assert.deepEqual(source, original);

  formula.elements[4]!.bounds.left += 10;
  assert.throws(() => reconstructAndroidPriceColumn(source), /Disconnected price digits/);
  formula.elements[4]!.bounds.left -= 10;
  formula.elements[3]!.text = "9,";
  assert.throws(() => reconstructAndroidPriceColumn(source), /geometry/);
  formula.elements[3]!.text = "0,";
  formula.bounds.top = 550;
  formula.bounds.bottom = 584;
  assert.throws(() => reconstructAndroidPriceColumn(source), /outside purchase rows/);
});
