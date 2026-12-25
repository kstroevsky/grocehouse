import assert from "node:assert/strict";
import test from "node:test";
import { buildAndroidColumnReview } from "@groceries/domain";
import { reconstructAndroidPriceColumn } from "../androidPriceColumn.js";
import type { NativeReceiptOcrResult } from "../receiptOcr.js";

type Cells = [number, string][];
function receipt(table: Cells[]): NativeReceiptOcrResult {
  return { imageWidth: 1000, imageHeight: 1600, coordinateSystem: "mlkit-image-pixels", rotationDegrees: 0,
    lines: table.flatMap((cells, i) => cells.map(([left, text]) => {
      const top = 240 + 60 * i;
      const elements = text.split(" ").map((word, j) => ({
        id: i + "-" + left + "-" + j, text: word, confidence: 1,
        bounds: { left: left + j * 36, top, right: left + j * 36 + 32, bottom: top + 36 },
      }));
      return { id: i + "-" + left, text, elements, confidence: 1,
        bounds: { left, top, right: elements.at(-1)!.bounds.right, bottom: top + 36 } };
    })) };
}

const coded: Cells[] = [
  [[100, "MARCHE U"]], [[100, "Apple"], [700, "1.05 € 11"]],
  [[100, "Pears"], [700, "1.06 e 1"]], [[100, "Soap"], [700, "1.20 €"], [780, "13"]],
  [[100, "TOTAL"], [360, "3 Article(s)"], [740, "3.31 e"]],
  [[100, "CB SANS CONTACT VX"], [520, "EUR"], [740, "3.31 €"]],
  [[100, "11 /"], [210, "5.50"], [350, "2.00 €"], [550, "0.11 €"], [750, "2.11 €"]],
  [[100, "13 / 20.00"], [350, "1.00 €"], [550, "0.20 €"], [750, "1.20 €"]],
  [[100, "TOTAL TVA"], [350, "3.00 €"], [550, "0.31 €"], [750, "3.31 €"]],
  [[100, "Nbre de lignes de vente ticket: 3"]],
];

const balance: Cells[] = [
  [[100, "NATURALIA"]], [[100, "Vous avez été servi(e) par Marie"]],
  [[100, "Ginger Beer"], [740, "2,80€"]], [[100, "Ginger Ale"], [740, "2,69€"]],
  [[100, "EPICERIE/BOISSONS."]], [[100, "Chips"], [740, "2,45€"]], [[100, "Biscuits"], [740, "2, 15#"]],
  [[100, "TOTAL HORS AVANTAGES"], [740, "10,09€"]], [[100, "NOMBRE D' ARTICLES:"], [740, "4"]],
  [[100, "Tota1"], [740, "10,09€"]], [[100, "RESTE A PAYER"], [740, "10,09€"]],
  [[450, "PAIEMENT"]], [[100, "CB EMV"], [740, "10,09e"]],
  [[100, "Rendu (ESPECES)"], [740, "0,00€"]], [[100, "Vente à emporter"]],
  [[100, "TVA"], [600, "H.T. T.V.A."]],
  [[100, "TVA 5.50 5,5%"], [400, "9,56"], [550, "0,53"], [740, "10,09"]],
  [[100, "Total TVA"], [400, "9,56 0,53"], [740, "10,09"]], [[100, "4 Article(s)"]],
];

test("v18 independently reconciles attached, separate and clipped tax codes without using them as counts", () => {
  for (const [table, amounts, held] of [[coded, [105, 106, 120], 1], [balance, [280, 269, 245, 215], 3]] as const) {
    const native = receipt(table);
    native.lines.reverse();
    const before = structuredClone(native);
    assert.equal(reconstructAndroidPriceColumn(native, 17), undefined);
    const c = reconstructAndroidPriceColumn(native, 18);
    assert.ok(c?.reviewable && "storeName" in c);
    const draft = buildAndroidColumnReview(c.result, c.priceColumn, "test", "2026-01-01T12:00:00Z", c.storeName);
    assert.deepEqual(draft.lines.map(l => l.paidAmount.minor), amounts);
    assert.ok(draft.lines.every(l => l.acquisitionQuantity === undefined && l.confidence! <= 0.2 && l.role === "stock"));
    assert.equal(draft.lines[held]!.confidence, 0);
    assert.equal(draft.lines[held]!.sourceRegion?.price?.x, table === coded ? 0.70 : 0.74);
    assert.deepEqual(native, before);
  }
});

test("v18 rejects missing evidence, competing prices and wrong VAT even when overall amounts match", () => {
  for (const [table, cases] of [
    [coded, [[1, 1, "1.05 € 1"], [2, 1, "1.06 e 2"], [2, 1, "1.06 e 13"], [3, 2, "11"],
      [4, 1, "4 Article(s)"], [5, 1, "USD"], [5, 2, "3.30 €"], [6, 1, "7.00"],
      [7, 0, "11 / 20.00"], [8, 2, "0.32 €"], [9, 0, "Nbre de lignes de vente ticket: 4"]]],
    [balance, [[2, 1, "2,80#"], [3, 0, "Remise"], [6, 1, "2, 1#"], [7, 1, "10,08€"], [8, 1, "3"],
      [9, 1, "10,08€"], [10, 1, "10,08€"], [12, 1, "10,08e"], [13, 1, "0,01€"],
      [16, 2, "0,54"], [17, 1, "9,57 0,52"], [18, 0, "3 Article(s)"]]],
  ] as const) {
    for (const [i, j, text] of cases) {
      const changed = structuredClone(table);
      changed[i]![j]![1] = text;
      assert.equal(reconstructAndroidPriceColumn(receipt(changed)), undefined, text);
    }
    const native = receipt(table);
    for (const l of native.lines.filter(l => /\d[.,]|Article\(s\)|CB /.test(l.text))) {
      assert.equal(reconstructAndroidPriceColumn({ ...native, lines: native.lines.filter(other => other !== l) }), undefined, l.text);
    }
    const price = native.lines.find(l => l.text === (table === coded ? "1.06 e 1" : "2,69€"))!;
    for (const part of [price, ...price.elements]) {
      part.bounds!.top -= 60;
      part.bounds!.bottom -= 60;
    }
    assert.equal(reconstructAndroidPriceColumn(native), undefined);
  }
  const swapped = structuredClone(coded);
  swapped[1]![1]![1] = "1.20 € 11";
  swapped[3]![1]![1] = "1.05 €";
  assert.equal(reconstructAndroidPriceColumn(receipt(swapped)), undefined);
});
