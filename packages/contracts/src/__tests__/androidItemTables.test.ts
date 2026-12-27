import assert from "node:assert/strict";
import test from "node:test";
import { buildAndroidColumnReview } from "@groceries/domain";
import { reconstructAndroidPriceColumn } from "../androidPriceColumn.js";
import { normalizedReceiptOcrObservationSchema, type NativeReceiptOcrResult } from "../receiptOcr.js";

type Cells = [number, string][];
function receipt(rows: Cells[]): NativeReceiptOcrResult {
  return { imageWidth: 1000, imageHeight: 1250, coordinateSystem: "mlkit-image-pixels", rotationDegrees: 0,
    lines: rows.flatMap((cells, i) => cells.map(([left, text]) => {
      const top = 200 + i * 60;
      const elements = text.split(" ").map((word, j) => ({
        id: i + "-" + left + "-" + j, text: word, confidence: 1,
        bounds: { left: left + j * 50, top, right: left + j * 50 + 45, bottom: top + 36 },
      }));
      return { id: i + "-" + left, text, elements, confidence: 1,
        bounds: { left, top, right: elements.at(-1)!.bounds.right, bottom: top + 36 } };
    })) };
}

const units: Cells[] = [
  [[100, "Article"], [450, "P.U.EUR Qté"], [830, "EUR"]],
  [[100, "Milk 500 g"], [450, "0,99"], [500, "2"], [740, "1,98 A T"]],
  [[100, "Tea"], [450, "0,50"], [500, "1"], [740, "0,50 A T"]],
  [[100, "Nombre de lignes: 2"]],
  [[100, "A payer"], [830, "2,48"]],
  [[810, "2,35 HT"]],
  [[100, "Total éligible TR (T):"], [830, "2,48"]],
  [[100, "Carte"], [830, "2,48"]],
  [[100, "TVA Taux MONT.TTC MONT.TVA"], [780, "TOTAL HT"]],
  [[100, "A 5,5%"], [450, "2,48 0,13"], [830, "2,35"]],
];

const taxCodes: Cells[] = [
  [[100, "TVA DESCRIPTION"], [530, "QTE X P.U. MONTANT TTC"]],
  [[100, "5 Oil"], [740, "1.69€"]],
  [[100, "5"], [160, "*Milk"], [740, "0.97€"]],
  [[100, "5 Bread"], [740, "4.95€"]],
  [[100, "3 ARTICLE (S)"], [430, "TOTAL A PAYER"], [740, "7.61€"]],
  [[100, "TITRES RESTAURANT EUR"], [740, "7.61€"]],
  [[100, "Taux"], [440, "TVA."], [730, "Hors Taxe"]],
  [[100, "5> 5.50"], [440, "0.40"], [740, "7.21"]],
  [[100, "Totaux:"], [440, "0.40"], [740, "7.21"]],
  [[100, "(3) Articles Eligibles aux TR"], [740, "7.61€"]],
];

test("v15 verifies separate unit prices and counts without substituting package sizes", () => {
  const native = receipt(units);
  native.lines[5]!.confidence = 0;
  native.lines.reverse();
  const original = structuredClone(native);
  assert.equal(reconstructAndroidPriceColumn(native, 14), undefined);
  const c = reconstructAndroidPriceColumn(native, 15);
  assert.ok(c?.reviewable);
  const draft = buildAndroidColumnReview(c.result, c.priceColumn, "test", "2026-01-01T12:00:00Z");
  assert.deepEqual(draft.lines.map(l => [l.rawText, l.paidAmount.minor, l.acquisitionQuantity?.value]),
    [["Milk 500 g", 198, 2], ["Tea", 50, 1]]);
  assert.equal(draft.lines[0]!.confidence, 0);
  assert.equal(draft.lines[0]!.sourceRegion?.price?.x, 0.74);
  assert.deepEqual(native, original);
  const marked = c.result.observations[0]!;
  assert.ok(marked.unitColumn);
  assert.equal(normalizedReceiptOcrObservationSchema.safeParse(marked).success, false);
  marked.unitColumn.count = 1;
  assert.throws(() => buildAndroidColumnReview(c.result, c.priceColumn, "test", "2026-01-01T12:00:00Z"), /Conflicting unit/);
});

test("v15 excludes separate and attached tax codes from quantities and prices", () => {
  const native = receipt(taxCodes);
  assert.equal(reconstructAndroidPriceColumn(native, 14), undefined);
  const c = reconstructAndroidPriceColumn(native);
  assert.ok(c?.reviewable);
  const draft = buildAndroidColumnReview(c.result, c.priceColumn, "test", "2026-01-01T12:00:00Z");
  assert.equal(draft.printedTotal?.minor, 761);
  assert.deepEqual(draft.lines.map(l => [l.rawText, l.paidAmount.minor, l.acquisitionQuantity]),
    [["Oil", 169, undefined], ["*Milk", 97, undefined], ["Bread", 495, undefined]]);
});

test("conflicting prices, counts, tax, tender or incomplete geometry withhold the entire draft", () => {
  for (const [source, cases] of [
    [units, [["0,99", "0,98"], ["2", "1"], ["1,98 A T", "1,98 B T"], ["Nombre de lignes: 2", "Nombre de lignes: 3"],
      ["2,35 HT", "2,34 HT"], ["Carte", "Espèces"], ["2,48 0,13", "2,48 0,12"], ["Tea", "Remise"]]],
    [taxCodes, [["5 Oil", "6 Oil"], ["5", "2"], ["5 Bread", "5 Remise"], ["0.97€", "0.97"],
      ["3 ARTICLE (S)", "4 ARTICLE (S)"], ["5> 5.50", "5> 6.50"], ["0.40", "0.41"], ["7.21", "7.22"],
      ["(3) Articles Eligibles aux TR", "(2) Articles Eligibles aux TR"]]],
  ] as const) {
    for (const [from, to] of cases) {
      const native = receipt(source.map(row => row.map(([x, text]) => [x, text === from ? to : text])));
      assert.equal(reconstructAndroidPriceColumn(native), undefined, from);
    }
    const native = receipt(source);
    for (let i = 0; i < native.lines.length; i++) {
      const missing = { ...native, lines: native.lines.filter((_, j) => j !== i) };
      assert.equal(reconstructAndroidPriceColumn(missing), undefined, native.lines[i]!.text);
    }
    const moved = structuredClone(native);
    const first = moved.lines.find(l => l.text === (source === units ? "1,98 A T" : "1.69€"))!;
    for (const token of [first, ...first.elements]) {
      token.bounds!.top += 60;
      token.bounds!.bottom += 60;
    }
    assert.equal(reconstructAndroidPriceColumn(moved), undefined);
  }
});
