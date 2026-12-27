import assert from "node:assert/strict";
import test from "node:test";
import { normalizeNativeReceiptOcr, readAndroidItemPairs } from "@groceries/contracts";
import { buildReceiptDraftFromOcrResult } from "@groceries/domain";
import type { NativeReceiptOcrLine, NativeReceiptOcrResult } from "../../../../modules/receipt-ocr";
import { previewNativeReceipt, previewWithDepositCheck } from "../previewNativeReceipt";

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
  assert.match(preview.interpretation, /experimental tilted total 2,00.*server review/);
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

function columnReceipt(): NativeReceiptOcrResult {
  const kiwi = line("kiwi", "Kiwi 5 * 0,79", 380, 450);
  kiwi.elements = ["Kiwi", "5", "*", "0,79"].map((text, index) =>
    line("k" + index, text, 200 + index * 120, 450));
  const pastry = line("pastry", "Gebäck 2,29 € x", 380, 700);
  pastry.elements = ["Gebäck", "2,29", "€", "x"].map((text, index) =>
    line("p" + index, text, 200 + index * 120, 700));
  return {
    ...tiltedReceipt(),
    lines: [
      line("store", "Market", 200, 150), line("header", "Prejs EUR", 840, 330),
      kiwi, line("kiwi-price", "3,95 B", 840, 450),
      line("fruit", "Mangos", 200, 570), line("unit", "1,00", 450, 570),
      line("times", "X", 560, 570), line("count", "4", 680, 570), line("fruit-price", "4,00 A", 840, 570),
      pastry, line("pieces", "2", 680, 700), line("pastry-price", "4,58 B", 840, 700),
      line("sum", "SUMMEe", 200, 850), line("total", "12,53", 840, 850),
      line("card", "Visa", 200, 920), line("payment", "12,53", 840, 920),
    ],
  };
}

test("column preview separates unit calculations from charges without changing source evidence", () => {
  const native = columnReceipt();
  const original = structuredClone(native);
  const preview = previewNativeReceipt(native, "test");
  assert.match(preview.interpretation, /experimental price column.*12,53.*server review/);
  assert.equal(preview.rows.length, 3);
  assert.match(preview.rows[0]!, /Kiwi · stock · 5× · 3,95/);
  assert.match(preview.rows[1]!, /Mangos · stock · 4× · 4,00/);
  assert.match(preview.rows[2]!, /Gebäck · stock · 2× · 4,58/);
  assert.deepEqual(native, original);
  assert.throws(() => buildReceiptDraftFromOcrResult(normalizeNativeReceiptOcr(native).result, "test"));
});

test("column preview rejects ambiguous or unmatched evidence, including balanced totals", () => {
  for (const change of [
    (lines: NativeReceiptOcrLine[]) => { lines.push(line("extra", "3", 690, 570)); },
    (lines: NativeReceiptOcrLine[]) => { lines.push(line("extra", "1,00", 450, 605)); },
    (lines: NativeReceiptOcrLine[]) => { lines[7]!.text = "3"; },
    (lines: NativeReceiptOcrLine[]) => { lines[2]!.elements[1]!.bounds = null; },
    (lines: NativeReceiptOcrLine[]) => { lines[15]!.text = "12,54"; },
    (lines: NativeReceiptOcrLine[]) => { lines[14]!.text = "unknown"; },
    (lines: NativeReceiptOcrLine[]) => { lines[8]!.text = "5,00 B"; },
  ]) {
    const native = columnReceipt();
    change(native.lines);
    assert.deepEqual(previewNativeReceipt(native, "test").rows, []);
  }
});

test("one deposit check adds evidence without replacing the label, price or original scan", async () => {
  const native = tiltedReceipt();
  const original = structuredClone(native);
  const calls: number[][] = [];
  const preview = await previewWithDepositCheck(native, "test", async (region) => {
    calls.push(region);
    return "Pfandartikel";
  });
  assert.deepEqual(calls, [[150, 625, 250, 615, 250, 655, 150, 665]]);
  assert.match(preview.rows[2]!, /Pfarıdartikel.*check possible deposit.*0,25.*Crop reads Pfandartikel/);
  assert.match(preview.interpretation, /server review required/);
  assert.equal(preview.rows.length, 3);
  assert.deepEqual(native, original);
});

test("inconclusive crops never turn into replacement items", async () => {
  for (const check of [async () => null, async () => "MILCH", async () => { throw new Error("unavailable"); }]) {
    const preview = await previewWithDepositCheck(tiltedReceipt(), "test", check);
    assert.match(preview.rows[2]!, /Pfarıdartikel.*0,25.*Crop inconclusive/);
    assert.doesNotMatch(preview.rows[2]!, /MILCH/);
  }
});

test("skip crop on missing corners, ambiguous labels, unsupported geometry or no deposit warning", async () => {
  let calls = 0;
  for (const change of [
    (native: NativeReceiptOcrResult) => { native.lines[6]!.corners = null; },
    (native: NativeReceiptOcrResult) => { native.lines[6]!.corners![0]!.x = -500; },
    (native: NativeReceiptOcrResult) => { native.lines.push(line("copy", "Pfarıdartikel", 200, 1250)); },
    (native: NativeReceiptOcrResult) => { native.lines[6]!.text = "Apfel"; },
  ]) {
    const native = tiltedReceipt();
    change(native);
    await previewWithDepositCheck(native, "test", async () => { calls++; return "Pfandartikel"; });
  }
  assert.equal(calls, 0);
});

test("only a corroborated clipped transaction reference can be separated from a tilted card receipt", () => {
  const native = tiltedReceipt();
  const reference = {
    ...line("reference", "TA-Nr 123456", 200, 980),
    bounds: null,
    corners: null,
    elements: [{ ...line("tag", "TA-Nr", 180, 980), bounds: null }, line("digits", "123456", 330, 980)],
  };
  native.lines.push(line("tax", "Steuer", 200, 850), reference);
  assert.match(previewNativeReceipt(native, "test").interpretation, /server review required/);
  const check = (changed: NativeReceiptOcrResult) => {
    const preview = previewNativeReceipt(changed, "test");
    assert.ok(!preview.rows.length || preview.interpretation.includes("manual recovery"));
  };
  check({ ...native, lines: native.lines.filter((l) => l.id !== "tax") });
  check({ ...native, lines: [...native.lines, { ...line("price-2", "1,50", 800, 990), bounds: null }] });
  reference.elements[1]!.bounds = line("moved", "123456", 200, 480).bounds;
  check(native);
});

test("a stray vertical glyph cannot suppress a decimal price or horizontal numeric evidence", () => {
  const native = tiltedReceipt();
  native.imageWidth = 1400;
  const noise = line("background", "0P", 1200, 550, 170);
  noise.corners = [{ x: 1180, y: 465 }, { x: 1200, y: 635 }, { x: 1220, y: 635 }, { x: 1200, y: 465 }];
  native.lines.push(noise);
  assert.equal(previewNativeReceipt(native, "test").rows.length, 3);
  noise.text = "0,50";
  assert.deepEqual(previewNativeReceipt(native, "test").rows, []);
  noise.text = "0P";
  noise.corners = null;
  assert.deepEqual(previewNativeReceipt(native, "test").rows, []);
});

test("piece preview uses the paid charge and leaves neighbouring quantities unknown", () => {
  const native = tiltedReceipt();
  const calculation = line("pieces", "4 Stk x 1, 19", 300, 455);
  calculation.elements = calculation.text.split(" ").map((text, i) => ({
    id: "piece-" + i, text, confidence: 1, corners: null,
    bounds: { left: 250 + i * 20, right: 268 + i * 20, top: 433, bottom: 477 },
  }));
  native.lines = [
    line("header", "EUR", 800, 280),
    line("first", "Quark", 200, 400), line("first-price", "4,76 B", 800, 405),
    calculation,
    line("second", "Brot", 200, 530), line("second-price", "1,30 B", 800, 535),
    line("third", "Tee", 200, 620), line("third-price", "1,49 B", 800, 625),
    line("total", "SUMME", 200, 720), line("amount", "7,55", 800, 725),
  ];
  const original = structuredClone(native);
  const preview = previewNativeReceipt(native, "pieces");
  assert.match(preview.interpretation, /server review required/);
  assert.equal(preview.rows.length, 3);
  assert.match(preview.rows[0]!, /Quark.*4×.*4,76/);
  assert.match(preview.rows[1]!, /Brot.*quantity unknown.*1,30/);
  assert.deepEqual(native, original);
  calculation.elements[4]!.text = "20";
  calculation.text = "4 Stk x 1, 20";
  assert.deepEqual(previewNativeReceipt(native, "mismatch").rows, []);
});

test("foreign per-kilo evidence stays read-only even under an apparent euro header", () => {
  const native = tiltedReceipt();
  const calculation = line("weight", "0,080 kg X 79,90", 300, 455);
  calculation.elements = calculation.text.split(" ").map((text, i) => ({
    id: "weight-" + i, text, confidence: 1, corners: null,
    bounds: { left: 250 + i * 20, right: 268 + i * 20, top: 433, bottom: 477 },
  }));
  const unit = line("unit", "SEK/kg", 420, 455);
  unit.elements = [{ id: "suffix", text: unit.text, bounds: unit.bounds, corners: null, confidence: 1 }];
  native.lines = [
    line("header", "EUR", 800, 280),
    line("first", "Ginger", 200, 400), line("first-price", "6,39 B", 800, 405),
    calculation, unit,
    line("second", "Tea", 200, 530), line("second-price", "1,30 B", 800, 535),
    line("third", "Bread", 200, 620), line("third-price", "1,49 B", 800, 625),
    line("total", "SUMME", 200, 720), line("amount", "9,18", 800, 725),
  ];
  const original = structuredClone(native);
  const preview = previewNativeReceipt(native, "foreign");
  assert.match(preview.interpretation, /0.080 kg × 79.90 SEK\/kg ≈ 6.39 SEK/);
  assert.deepEqual(preview.rows, []);
  assert.deepEqual(native, original);
  unit.text = "EUR/kg";
  unit.elements[0]!.text = unit.text;
  const euro = previewNativeReceipt(native, "euro");
  assert.match(euro.rows[0]!, /Ginger.*0[.]08 kg.*6,39/);
  assert.match(euro.rows[1]!, /Tea.*quantity unknown/);
});

test("foreign totals stay read-only and a competing coupon total suppresses the hint", () => {
  const native = tiltedReceipt();
  native.lines = [
    line("a", "Eggs", 120, 330), line("p", "2,15", 800, 330),
    line("sum", "SUMA PLN", 120, 700), line("total", "117,57", 800, 702),
  ];
  const preview = previewNativeReceipt(native, "polish");
  assert.deepEqual(preview.rows, []);
  assert.match(preview.interpretation, /Check printed total: 117.57 PLN/);
  assert.doesNotMatch(preview.interpretation, /€/);
  native.lines[2]!.text = "YHTEENSÄ";
  assert.match(previewNativeReceipt(native, "finnish").interpretation, /117.57 \(currency unknown\)/);
  native.lines.push(line("second", "SUMME €", 120, 820));
  assert.doesNotMatch(previewNativeReceipt(native, "competing").interpretation, /Check printed total/);
});

test("electronic euro preview retains two held charges with no default item counts", () => {
  const native = tiltedReceipt();
  native.lines = [
    line("vat", "VAT: AB123", 150, 200),
    line("first", "Eggs", 150, 400), line("one", "€6.59", 800, 400),
    line("second", "Hummus", 150, 485), line("two", "€0.64", 800, 485),
    line("sum", "Total:", 150, 600), line("total", "E7.23", 800, 590),
    line("analysis", "VAT ANALYSIS", 350, 720), line("tax", "7.23", 550, 830),
    line("paid", "Paid by:", 150, 970), line("eft", "EFT", 450, 965), line("tender", "€7.23", 800, 963),
  ];
  const original = structuredClone(native);
  const preview = previewNativeReceipt(native, "euro");
  assert.match(preview.interpretation, /total 7,23.*server review required/);
  assert.equal(preview.rows.length, 2);
  assert.match(preview.rows[0]!, /Eggs.*quantity unknown.*6,59/);
  assert.match(preview.rows[1]!, /Hummus.*quantity unknown.*0,64/);
  assert.deepEqual(native, original);
  native.lines.at(-1)!.text = "€7.24";
  const conflict = previewNativeReceipt(native, "disagree");
  assert.deepEqual(conflict.rows, []);
  assert.doesNotMatch(conflict.interpretation, /Check printed total/);
});

test("partial international pairs appear as checks only and leave missing items unresolved", () => {
  const native = tiltedReceipt();
  native.lines = [
    line("a", "Tea", 150, 400), line("one", "2,00", 800, 400),
    line("b", "Coffee", 150, 485), line("two", "3,49", 800, 485),
    line("c", "Unmatched", 150, 570),
    line("sum", "YHTEENSÄ", 150, 720), line("total", "8,99", 800, 720),
  ];
  for (const row of native.lines) row.corners = null;
  const original = structuredClone(native);
  const preview = previewNativeReceipt(native, "partial");
  assert.deepEqual(preview.rows, []);
  assert.match(preview.interpretation, /read-only.*\nTea · 2,00\nCoffee · 3,49/);
  assert.doesNotMatch(preview.interpretation, /Unmatched|€|server review required/);
  assert.deepEqual(native, original);
  native.lines.push({ ...line("extra", "Other", 300, 405), corners: null });
  assert.doesNotMatch(previewNativeReceipt(native, "ambiguous").interpretation, /Possible item prices/);
});

test("partial preview hides suspect digits without inventing a replacement or dropping the name", () => {
  const native = tiltedReceipt();
  native.lines = [
    line("a", "Milk", 150, 400), line("one", "1,88 A", 800, 400),
    line("b", "Tea", 150, 850), line("two", "2,49 B", 800, 850),
    line("broken", "0,9$ A", 800, 300), line("broken2", "2,8E A", 800, 510),
    line("sum", "Total", 150, 1100), line("total", "9,99", 800, 1100),
  ].map(row => ({ ...row, corners: null }));
  const original = structuredClone(native);
  const preview = previewNativeReceipt(native, "uncertain");
  assert.match(preview.interpretation, /Milk · Check price on photo\nTea · 2,49 B/);
  assert.doesNotMatch(preview.interpretation, /1,88|1,89/);
  assert.deepEqual(preview.rows, []);
  assert.deepEqual(native, original);
});

test("international summary variants only offer a read-only total with no inferred currency", () => {
  const native = tiltedReceipt();
  native.lines = [
    line("subtotal", "TOTAL TAX", 150, 500), line("tax", "2.00", 800, 500),
    line("sum", "Total Amount:", 150, 710), line("total", "35. 22", 800, 710),
  ];
  const original = structuredClone(native);
  const preview = previewNativeReceipt(native, "amount");
  assert.match(preview.interpretation, /Check printed total: 35[.]22 \(currency unknown\)/);
  assert.deepEqual(preview.rows, []);
  assert.deepEqual(native, original);
  native.lines.push(line("other", "Total to pay", 150, 820));
  assert.doesNotMatch(previewNativeReceipt(native, "conflict").interpretation, /Check printed total/);
});

test("the guide explains an item reduction once without creating a purchase row or changing the scan", () => {
  const native = tiltedReceipt();
  native.lines = [
    line("eur", "EUR", 800, 200),
    line("product", "Pesto", 150, 350), line("price", "1,99 AW", 800, 352),
    line("promo", "App Preis / Rabatt", 150, 420), line("off", "-0,30", 780, 424),
    line("total", "Zu zahlen", 150, 620), line("sum", "1,69", 800, 622),
    line("cash", "Karte", 150, 720), line("tender", "1,69", 800, 722),
  ];
  const original = structuredClone(native);
  const preview = previewNativeReceipt(native, "discount");
  assert.deepEqual(preview.rows, []);
  assert.match(preview.interpretation, /Pesto · 1[.]99 − 0[.]30 = 1[.]69 after discount/);
  assert.deepEqual(native, original);
  native.lines[3]!.text = "Basket Discounts:";
  assert.doesNotMatch(previewNativeReceipt(native, "basket").interpretation, /after discount/);
});

test("photo hints without a total never appear as provisional charges", () => {
  const native = tiltedReceipt();
  native.lines = [
    line("header", "EUR", 800, 280),
    line("a", "Milk", 200, 400), line("p1", "1,79 A", 800, 400),
    line("b", "Tea", 200, 465), line("p2", "1,73 A", 800, 465),
    line("c", "Tea", 200, 530), line("p3", "1,79 A", 800, 530),
  ].map(row => ({ ...row, corners: null }));
  assert.equal(readAndroidItemPairs(native).length, 3);
  const preview = previewNativeReceipt(native, "test");
  assert.deepEqual(preview.rows, []);
  assert.doesNotMatch(preview.interpretation, /Possible item prices|1[.,]7[39]/);
});
