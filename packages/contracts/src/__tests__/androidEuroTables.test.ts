import assert from "node:assert/strict";
import test from "node:test";
import { buildAndroidColumnReview } from "@groceries/domain";
import { reconstructAndroidPriceColumn } from "../androidPriceColumn.js";
import { requiresTotalLayout } from "../androidReceiptTotal.js";
import { normalizedReceiptOcrObservationSchema, type NativeReceiptOcrResult } from "../receiptOcr.js";

function line(text: string, top: number, left: number) {
  const elements = text.split(" ").map((word, i) => ({
    id: top + "-" + left + "-" + i, text: word, confidence: 1,
    bounds: { left: left + i * 36, top, right: left + i * 36 + 32, bottom: top + 36 },
  }));
  return { id: top + "-" + left, text, elements, confidence: 1,
    bounds: { left, top, right: elements.at(-1)!.bounds.right, bottom: top + 36 } };
}

function table(rows: string[][]): NativeReceiptOcrResult {
  return { coordinateSystem: "mlkit-image-pixels", rotationDegrees: 0, imageWidth: 1000, imageHeight: 1200,
    lines: rows.flatMap((cells, i) => cells.map((text, j) =>
      line(text, 150 + 65 * i, j === 0 ? 100 : j === cells.length - 1 ? 740 : 460))) };
}

const italian = [
  ["DESCRIZIONE", "PREZZO IVA"], ["++Chocolate", "1,65 C"], ["Latte", "0,79 D"], ["Cola", "1,49 D"],
  ["ARTICOLI", "3"], ["TOTALE COMPLESSIVO €", "3,93"], ["DI CUI IVA", "0,56"],
  ["PAGAMENTO ELETTRONICO", "3,93"], ["RESTO", "0,00"], ["IMPORTO PAGATO", "3,93"],
  ["C: IVA 10,00%"], ["D: IVA 22,00%"],
];
const french = [
  ["Designation", "MONTANT €"], ["Vendeur 2 GERANT"], ["#Milk", "1.95"], ["#Milk", "1.95"],
  ["AVANTAGE PRIX D'AMI 3%", "-0.12"], ["TOTAL", "3.78"], ["CARTE CREDIT", "3.78"],
  ["Tva 1 5.50%", "3.58", "0.20"], ["Total Tva", "0.20"],
];

function review(native: NativeReceiptOcrResult) {
  const column = reconstructAndroidPriceColumn(native, 13);
  assert.ok(column?.reviewable);
  return buildAndroidColumnReview(column.result, column.priceColumn, "test", "2026-01-01T12:00:00Z");
}

test("Italian tagged charges require a printed count, matching payments and independent tax evidence", () => {
  const native = table(italian);
  native.lines.reverse();
  const saved = structuredClone(native);
  assert.equal(requiresTotalLayout(native.lines, 13), true);
  assert.equal(reconstructAndroidPriceColumn(native, 12), undefined);
  const draft = review(native);
  assert.equal(draft.printedTotal?.minor, 393);
  assert.deepEqual(draft.lines.map(l => [l.rawText, l.paidAmount.minor, l.acquisitionQuantity]),
    [["++Chocolate", 165, undefined], ["Latte", 79, undefined], ["Cola", 149, undefined]]);
  assert.deepEqual(native, saved);
  const observed = structuredClone(italian);
  observed[5]![0] = "TOTALE COWPLESSIVO €";
  observed[6]![1] = "056";
  assert.equal(review(table(observed)).printedTotal?.minor, 393);
  for (const [i, j, text] of [
    [1, 0, "Sconto articolo"], [2, 1, "0,79 C"], [3, 1, "1,49"], [4, 1, "4"],
    [5, 0, "TOTALE COMPLESSIVO"], [6, 1, "055"], [7, 1, "3,94"], [8, 1, "0,01"],
    [9, 1, "3,92"], [10, 0, "C: IVA 20,00%"], [11, 0, "C: IVA 10,00%"],
  ] as const) {
    const changed = structuredClone(italian);
    changed[i]![j] = text;
    assert.equal(reconstructAndroidPriceColumn(table(changed)), undefined, text);
  }
});

test("French basket reductions stay negative, separate from repeated items, and unavailable on the wire", () => {
  const native = table(french);
  assert.equal(reconstructAndroidPriceColumn(native, 12), undefined);
  const draft = review(native);
  assert.deepEqual(draft.lines.map(l => [l.role, l.paidAmount.minor]),
    [["stock", 195], ["stock", 195], ["discount", -12]]);
  assert.equal(draft.lines[2]!.productId, undefined);
  assert.notEqual(draft.lines[0]!.sourceRegion?.price?.y, draft.lines[1]!.sourceRegion?.price?.y);
  const column = reconstructAndroidPriceColumn(native)!;
  const marked = column.result.observations.find(o => o.basketDiscount);
  assert.ok(marked);
  assert.equal(normalizedReceiptOcrObservationSchema.safeParse(marked).success, false);
  for (const [i, j, text] of [
    [0, 1, "MONTANT E"], [2, 0, "#Consigne"], [2, 1, "1.96"], [4, 0, "AVANTAGE PRIX D'AMI 4%"],
    [4, 1, "0.12"], [4, 1, "-0.11"], [5, 1, "3.90"], [6, 1, "3.77"],
    [7, 0, "TVA 1 20.00%"], [7, 1, "3.59"], [8, 1, "0.21"],
  ] as const) {
    const changed = structuredClone(french);
    changed[i]![j] = text;
    assert.equal(reconstructAndroidPriceColumn(table(changed)), undefined, text);
  }
});

test("a balanced amount cannot resolve a shifted, duplicated or incomplete table", () => {
  for (const rows of [italian, french]) {
    const native = table(rows);
    const price = native.lines.find(l => l.text === (rows === italian ? "0,79 D" : "1.95"))!;
    const index = native.lines.indexOf(price);
    for (const dy of [-65, -33, 33, 65]) {
      const changed = structuredClone(native);
      changed.lines[index] = line(price.text, price.bounds!.top + dy, 740);
      assert.equal(reconstructAndroidPriceColumn(changed), undefined);
    }
    for (const extra of [line("EUR 1.00", 30, 200), line("0.50", 290, 480), line("USD", 1000, 100)]) {
      assert.equal(reconstructAndroidPriceColumn({ ...native, lines: [...native.lines, extra] }), undefined);
    }
    for (let i = 0; i < native.lines.length; i++) {
      assert.equal(reconstructAndroidPriceColumn({ ...native, lines: native.lines.filter((_, j) => i !== j) }), undefined);
    }
  }
});
