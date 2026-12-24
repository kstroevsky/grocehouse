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

function splitReceipt(): NativeReceiptOcrResult {
  const token = (text: string, top: number, left: number) => ({
    id: top + "-" + left, text, confidence: 1,
    bounds: { left, top, right: left + 110, bottom: top + 36 },
    elements: text.split(" ").map((word, i) => ({
      id: top + "-" + left + "-" + i, text: word, confidence: 1,
      bounds: { left: left + i * 30, top, right: left + i * 30 + 25, bottom: top + 36 },
    })),
  });
  const money = (name: string, amount: string, top: number) =>
    [token(name, top, 80), token("EUR", top, 540), token(amount, top, 750)];
  const tax = (name: string, net: string, vat: string, gross: string, top: number) =>
    [token(name, top, 80), token(net, top, 330), token(vat, top, 540), token(gross, top, 750)];
  return { ...receipt(), lines: [
    token("EUR", 140, 750),
    token("Milk", 200, 80), token("2,44 B", 202, 750),
    token("2 Stk x", 245, 160), token("1,22", 245, 340),
    token("Tea", 300, 80), token("2,07 A", 302, 750),
    token("Fruit", 360, 80), token("1,29 B", 362, 750),
    ...money("SUMME", "5,80", 440), ...money("Geg. BAR", "10,00", 520),
    ...money("Rückgeld BAR", "4,20", 580),
    ...tax("Steuer %", "Netto", "Steuer", "Brutto", 670),
    ...tax("A= 19,0%", "1,74", "0,33", "2,07", 740),
    ...tax("B= 7,0%", "3,49", "0,24", "3,73", 810),
    ...tax("Gesamtbetrag", "5,23", "0,57", "5,80", 880),
  ] };
}

test("v12 joins a separated piece price only inside a complete independently reconciled column", () => {
  const native = splitReceipt();
  native.lines[4]!.elements[0]!.confidence = 0;
  native.lines.reverse();
  const original = structuredClone(native);
  assert.equal(reconstructAndroidPriceColumn(native, 11), undefined);
  const review = reconstructAndroidPriceColumn(native, 12);
  assert.equal(review?.reviewable, true);
  assert.ok(review && "storeName" in review);
  assert.equal(review.storeName, "Unknown store");
  const formula = review.result.observations.filter(o => o.pieceContinuation);
  assert.equal(formula.length, 1);
  assert.equal(formula[0]!.text, "2 * 1,22");
  assert.equal(formula[0]!.confidence, 0);
  assert.equal(formula[0]!.x, 0.16);
  assert.equal(formula[0]!.width, 0.29);
  assert.ok(review.result.observations.every(o => !["1,22", "10,00", "4,20", "3,73", "0,57"].includes(o.text)));
  assert.deepEqual(native, original);
});

test("v12 refuses conflicting item, unit, payment or tax evidence even when the grand total agrees", () => {
  for (const [index, text] of [
    [1, "Pfand"], [2, "2,44 A"], [3, "3 Stk x"], [4, "1,21"], [4, "1,22 B"],
    [6, "2,08 A"], [8, "1,29 C"], [10, "GBP"], [14, "9,99"], [17, "4,21"],
    [19, "Brutto"], [22, "B= 19,0%"], [23, "1,75"], [25, "2,08"], [33, "5,81"],
  ] as const) {
    const native = splitReceipt();
    const line = native.lines[index]!;
    line.text = text;
    line.elements = text.split(" ").map((word, i) => ({ ...line.elements[i] ?? line.elements[0]!, text: word }));
    assert.equal(reconstructAndroidPriceColumn(native), undefined, text);
  }
  for (const change of ["missing", "extra", "shift", "tie", "conflict", "same total", "wrong class"] as const) {
    const native = splitReceipt();
    const rows = native.lines;
    if (change === "missing") rows.splice(4, 1);
    if (change === "extra") rows.push({ ...rows[4]!, id: "duplicate" });
    if (change === "shift" || change === "tie") {
      const row = rows[change === "shift" ? 4 : 6]!;
      const dy = change === "shift" ? 55 : -100;
      for (const part of [row, ...row.elements]) {
        part.bounds!.top += dy;
        part.bounds!.bottom += dy;
      }
    }
    if (change === "conflict") rows[4]!.elements[0]!.text = "1,23";
    if (change === "same total") {
      rows[6]!.text = "2,08 A"; rows[6]!.elements[0]!.text = "2,08";
      rows[8]!.text = "1,28 B"; rows[8]!.elements[0]!.text = "1,28";
    }
    if (change === "wrong class") {
      rows[23]!.text = rows[23]!.elements[0]!.text = "1,73";
      rows[24]!.text = rows[24]!.elements[0]!.text = "0,34";
    }
    assert.equal(reconstructAndroidPriceColumn(native), undefined, change);
  }
});
