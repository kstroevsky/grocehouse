import assert from "node:assert/strict";
import test from "node:test";
import { normalizeNativeReceiptOcr } from "@groceries/contracts";
import { buildReceiptDraftFromOcrResult } from "@groceries/domain";
import type { NativeReceiptOcrLine, NativeReceiptOcrResult } from "../../../../modules/receipt-ocr";
import { previewNativeReceipt } from "../previewNativeReceipt";

function line(id: string, text: string, x: number, y: number, height = 50): NativeReceiptOcrLine {
  const left = x - 50;
  const right = x + 50;
  const top = y - height / 2;
  const bottom = y + height / 2;
  return {
    id, text, bounds: { left, top, right, bottom }, confidence: 0.5, elements: [],
    corners: [{ x: left, y: top + 10 }, { x: right, y: top }, { x: right, y: bottom - 10 }, { x: left, y: bottom }],
  };
}

function tiltedReceipt(): NativeReceiptOcrResult {
  return {
    engine: "mlkit-latin-bundled", imageWidth: 1000, imageHeight: 1600,
    rotationDegrees: 0, coordinateSystem: "mlkit-image-pixels",
    lines: [
      line("store", "Kaufland", 200, 120), line("header", "Preis EUR", 800, 280),
      line("product", "Milch", 200, 480), line("price", "1,50 A", 800, 420),
      line("deposit", "Pfandartikel", 200, 560), line("depositPrice", "0,25 A", 800, 500),
      line("unclear", "Pfarıdartikel", 200, 640), line("unclearPrice", "0,25 A", 800, 580),
      line("sum", "Sume", 200, 720), line("total", "2,00", 800, 660, 80),
      line("card", "Kartenzahlung", 200, 780), line("payment", "2,00", 800, 720),
    ],
  };
}

test("tilted footer preview preserves independent charges and never rewrites submitted evidence", () => {
  const native = tiltedReceipt();
  const before = structuredClone(native);
  const preview = previewNativeReceipt(native, "test");
  assert.match(preview.interpretation, /experimental tilted total 2,00.*manual recovery/);
  assert.equal(preview.rows.length, 3);
  assert.match(preview.rows[0]!, /Milch.*1,50/);
  assert.match(preview.rows[1]!, /Pfandartikel.*deposit.*0,25/);
  assert.match(preview.rows[2]!, /check possible deposit.*0,25/);
  assert.deepEqual(native, before);
  assert.throws(() => buildReceiptDraftFromOcrResult(normalizeNativeReceiptOcr(native).result, "test"),
    /3 receipt labels and 4 charge rows/);
});

test("footer projection needs consistent price edges, geometry, two unique matching amounts and reconciled cents", () => {
  for (const change of [
    (lines: NativeReceiptOcrLine[]) => { lines[3]!.corners = null; },
    (lines: NativeReceiptOcrLine[]) => { lines[3] = line("price", "1,50 A", 650, 420); },
    (lines: NativeReceiptOcrLine[]) => { lines[11]!.text = "3,00"; },
    (lines: NativeReceiptOcrLine[]) => { lines[3]!.text = "1,60 A"; },
    (lines: NativeReceiptOcrLine[]) => { lines.push(line("extra", "2,00", 800, 718)); },
    (lines: NativeReceiptOcrLine[]) => { lines[10]!.text = "BAR"; },
  ]) {
    const native = tiltedReceipt();
    change(native.lines);
    const preview = previewNativeReceipt(native, "test");
    assert.deepEqual(preview.rows, []);
    assert.match(preview.interpretation, /cannot reconcile/);
  }
});
