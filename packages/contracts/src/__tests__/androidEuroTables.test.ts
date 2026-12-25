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

const dutch = [
  ["LIDL"], ["OMSCHRIJVING", "EUR"], ["Pears", "10,00 B"], ["Lidl Plus korting", "-0,80"],
  ["Juice", "5,99 C"], ["Oil", "10,35 B"], ["Aantal", "3 art."], ["Totaal", "25,54"],
  ["Bankpas", "25,54"], ["Kopie Kaarthouder"], ["Kaartbetaling", "Totaal EUR 25,54"],
  ["Betaling gelukt"], ["Bedr.Excl", "BTW", "Bedr.Incl"], ["B9", "17,94", "1,61", "19,55"],
  ["C 21", "4,95", "1,04", "5,99"], ["Jouw totale besparing is"], ["0,80 EUR"],
];
const departments = [
  ["MONOPRIX"], ["OPERATION: VENTE"], ["EPICERIE/BOISSONS.."],
  ["T RIZ", "2.39 EUR"], ["T GRISSINI", "2.89 EUR"], ["T BRIOCHE", "2.55 EUR"],
  ["FRUITS/LEGUMES..."], ["J BETTERAVE", "2.29 EUR"],
  ["TOTAL HORS PROMOTION:", "10.12 EUR"], ["NOMBRE D'ARTICLES", "4"],
  ["RESTE A PAYER", "10.12 EUR"], ["PAIEMENT"], ["TR Eligible(10.12 EUR)"],
  ["CARTE", "10.12 EUR"], ["NOMBRE D'ARTICLES : 4"], ["VENTILATION PAR TAUX TVA"],
  ["CODE TAUX TOT.HT", "T.V.A T.T.C"], ["6", "5.50%", "9.5924 0.5276 10.12"],
  ["TOTAL TVA", "9.5924 0.5276 10.12"],
];

function counted(rows: string[][], tilt = false): NativeReceiptOcrResult {
  return { ...table([]), imageHeight: 1600,
    lines: rows.flatMap((cells, i) => cells.map((text, j) => {
      const left = cells.length === 4 ? [90, 300, 550, 740][j]! : j === 0 ? 90 : j === cells.length - 1 ? 740 : 430;
      return line(text, 230 + i * 65 + (tilt && j === 1 && i <= 8 ? 20 : 0), left);
    })) };
}

test("v14 recovers a tilted Dutch discount as a separate held row and checks VAT classes", () => {
  const native = counted(dutch, true);
  native.lines.reverse();
  const original = structuredClone(native);
  assert.equal(reconstructAndroidPriceColumn(native, 13), undefined);
  const column = reconstructAndroidPriceColumn(native, 14);
  assert.ok(column?.reviewable && "storeName" in column);
  assert.equal(column.storeName, "Lidl");
  const draft = buildAndroidColumnReview(column.result, column.priceColumn, "test", "2026-01-01T12:00:00Z");
  assert.deepEqual(draft.lines.map(l => [l.rawText, l.role, l.paidAmount.minor]),
    [["Pears", "stock", 1000], ["Lidl Plus korting", "discount", -80], ["Juice", "stock", 599], ["Oil", "stock", 1035]]);
  assert.equal(draft.lines[1]!.productId, undefined);
  assert.equal(draft.printedTotal?.minor, 2554);
  assert.deepEqual(native, original);
  for (const [i, j, text] of [
    [1, 1, "GBP"], [2, 1, "10,00 C"], [3, 1, "0,80"], [6, 1, "4 art."], [8, 1, "25,55"],
    [10, 1, "Totaal EUR 25,53"], [11, 0, "Betaling mislukt"], [13, 0, "B8"],
    [14, 2, "1,03"], [16, 0, "0,79 EUR"], [5, 0, "Statiegeld"],
  ] as const) {
    const changed = structuredClone(dutch);
    changed[i]![j] = text;
    assert.equal(reconstructAndroidPriceColumn(counted(changed, true)), undefined, text);
  }
});

test("v14 requires both French counts, the balance, payment and four-decimal VAT reconciliation", () => {
  const native = counted(departments);
  assert.equal(reconstructAndroidPriceColumn(native, 13), undefined);
  const column = reconstructAndroidPriceColumn(native);
  assert.ok(column?.reviewable && "storeName" in column);
  assert.equal(column.storeName, "Monoprix");
  const draft = buildAndroidColumnReview(column.result, column.priceColumn, "test", "2026-01-01T12:00:00Z");
  assert.equal(draft.printedTotal?.minor, 1012);
  assert.deepEqual(draft.lines.map(l => l.paidAmount.minor), [239, 289, 255, 229]);
  assert.ok(draft.lines.every(l => l.sourceRegion?.price?.x === 0.74 && l.acquisitionQuantity === undefined));
  for (const [i, j, text] of [
    [3, 0, "T REMISE"], [4, 1, "2.89 USD"], [8, 1, "10.13 EUR"], [9, 1, "3"],
    [10, 1, "10.11 EUR"], [12, 0, "TR Eligible(9.12 EUR)"], [13, 1, "9.12 EUR"],
    [14, 0, "NOMBRE D'ARTICLES : 5"], [17, 1, "5.51%"], [17, 2, "9.5923 0.5276 10.12"],
    [18, 1, "9.5924 0.5277 10.12"],
  ] as const) {
    const changed = structuredClone(departments);
    changed[i]![j] = text;
    assert.equal(reconstructAndroidPriceColumn(counted(changed)), undefined, text);
  }
});

test("counted tables reject shifts and extra evidence even if the printed sum still balances", () => {
  for (const [rows, price] of [[dutch, "5,99 C"], [departments, "2.89 EUR"]] as const) {
    const native = counted(rows, rows === dutch);
    const charge = native.lines.find(l => l.text === price)!;
    for (const offset of [-65, -32, 32, 65]) {
      const moved = line(price, charge.bounds!.top + offset, 740);
      assert.equal(reconstructAndroidPriceColumn({ ...native, lines: native.lines.map(l => l === charge ? moved : l) }), undefined);
    }
    const extra = line("0,50", charge.bounds!.top, 450);
    assert.equal(reconstructAndroidPriceColumn({ ...native, lines: [...native.lines, extra] }), undefined);
    assert.equal(reconstructAndroidPriceColumn({ ...native, lines: native.lines.filter(l => l !== charge) }), undefined);
  }
});

const promotional = [
  ["Designation", "MONTANT €"], ["Vendeur 6 GERANT"],
  ["#Granola 375G", "4.99"], ["#Tomatoes", "1.25"], ["#Chocolate", "4.39"],
  ["#**Milk 1L", "1.79"], ["(Prix Promot ion)"], ["AVANTAGE PRIX D'AMI 3%", "-0.32"],
  ["TOTAL", "12.10"], ["CARTE CREDIT", "12.10"], ["(Payab le en titre restaurant 12.10)"],
  ["Tva 1 5.50%", "11.47", "0.63"], ["Total Tva", "0.63"],
  ["Ticket:1.1234 Le 20/02/2026 16h30 B123a"],
];

test("v16 includes the promoted charge once and excludes it from the loyalty base", () => {
  const native = table(promotional);
  const card = native.lines.find(l => l.text === "CARTE CREDIT")!;
  card.elements[1]!.bounds!.bottom += 1;
  native.lines.reverse();
  const original = structuredClone(native);
  assert.equal(reconstructAndroidPriceColumn(native, 15), undefined);
  const column = reconstructAndroidPriceColumn(native, 16);
  assert.ok(column?.reviewable && "storeName" in column);
  assert.equal(column.storeName, "Unknown store");
  const draft = buildAndroidColumnReview(column.result, column.priceColumn, "test", "2026-01-01T12:00:00Z");
  assert.deepEqual(draft.lines.map(l => [l.role, l.paidAmount.minor]),
    [["stock", 499], ["stock", 125], ["stock", 439], ["stock", 179], ["discount", -32]]);
  assert.equal(draft.lines[3]!.rawText, "#**Milk 1L");
  assert.equal(draft.lines[4]!.productId, undefined);
  assert.equal(draft.printedTotal?.minor, 1210);
  assert.deepEqual(native, original);
  card.elements[1]!.bounds!.bottom += 1;
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
  const price = table(promotional);
  price.lines.find(l => l.text === "1.79")!.elements[0]!.bounds!.bottom += 1;
  assert.equal(reconstructAndroidPriceColumn(price), undefined);
});

test("v16 rejects unpaired promotion flags, ambiguous savings and altered evidence", () => {
  for (const [from, to] of [
    ["#**Milk 1L", "#Milk 1L"], ["#Tomatoes", "#*Tomatoes"], ["#**Milk 1L", "#**Consigne"],
    ["(Prix Promot ion)", "(Prix Promotion 0.30)"], ["AVANTAGE PRIX D'AMI 3%", "AVANTAGE PRIX D'AMI 4%"],
    ["-0.32", "0.32"], ["0.63", "0.64"], ["(Payab le en titre restaurant 12.10)", "(Payable en titre restaurant 12.42)"],
  ]) {
    const changed = table(promotional.map(row => row.map(word => word === from ? to! : word)));
    assert.equal(reconstructAndroidPriceColumn(changed), undefined, from);
  }
  const moved = structuredClone(promotional);
  moved.splice(4, 0, ...moved.splice(6, 1));
  assert.equal(reconstructAndroidPriceColumn(table(moved)), undefined);
  assert.equal(reconstructAndroidPriceColumn(table(promotional.filter((_, i) => i !== 6))), undefined);
  // All totals and payment still balance, but 3% of the eligible €10.43
  // would be €0.31. Do not locate the promotion by matching the grand total.
  const balanced = structuredClone(promotional);
  balanced[4]![1] = "4.19";
  balanced[5]![1] = "1.99";
  assert.equal(reconstructAndroidPriceColumn(table(balanced)), undefined);
});

const multibuy = [
  ["TESCO"], ["SPREAD", "EUR1.50"], ["BEANS", "EURO.62"], ["BEANS", "EURO. 62"],
  ["TOTAL", "EUR2.74"], ["MULTIBUY SAVINGS"], ["TOTAL SAVINGS", "-0.25"],
  ["CC Spread", "-0.25"], ["TOTAL TO PAY", "2.49"], ["Debit Mastercard", "2.49"],
  ["CHANGE DUE", "EURO.00"], ["Qualifying Spend", "2.49"],
];

test("v17 keeps repeated euro prices separate and counts the multibuy reduction once", () => {
  const native = table(multibuy);
  native.lines.reverse();
  const original = structuredClone(native);
  assert.equal(reconstructAndroidPriceColumn(native, 16), undefined);
  const c = reconstructAndroidPriceColumn(native, 17);
  assert.ok(c?.reviewable && "storeName" in c);
  const draft = buildAndroidColumnReview(c.result, c.priceColumn, "test", "2026-01-01T12:00:00Z", c.storeName);
  assert.equal(draft.storeName, "Tesco");
  assert.equal(draft.printedTotal?.minor, 249);
  assert.deepEqual(draft.lines.map(l => [l.rawText, l.role, l.paidAmount.minor]), [
    ["SPREAD", "stock", 150], ["BEANS", "stock", 62], ["BEANS", "stock", 62],
    ["TOTAL SAVINGS", "discount", -25],
  ]);
  assert.equal(draft.lines[3]!.productId, undefined);
  assert.equal(draft.lines[1]!.confidence, 0);
  assert.equal(draft.lines[2]!.confidence, 0);
  assert.notEqual(draft.lines[1]!.sourceRegion?.price?.y, draft.lines[2]!.sourceRegion?.price?.y);
  assert.ok(draft.lines.every(l => l.acquisitionQuantity === undefined));
  assert.deepEqual(native, original);
});

test("v17 rejects unsupported fractional amounts, competing rows and inconsistent multibuy summaries", () => {
  for (const [i, j, text] of [
    [0, 0, "Other"], [1, 1, "EUR1.51"], [2, 0, "PEAS"], [2, 1, "EUR.62"],
    [2, 1, "EURO.63"], [2, 1, "EUR0.62"], [3, 1, "EURO. 6Z"], [4, 1, "EUR2.75"],
    [6, 1, "0.25"], [7, 0, "CC Other"], [7, 1, "-0.26"], [8, 1, "2.48"],
    [9, 1, "2.48"], [10, 1, "EUR0.01"], [11, 1, "2.50"],
  ] as const) {
    const changed = structuredClone(multibuy);
    changed[i]![j] = text;
    assert.equal(reconstructAndroidPriceColumn(table(changed)), undefined, text);
  }
  const native = table(multibuy);
  for (const l of native.lines) {
    assert.equal(reconstructAndroidPriceColumn({ ...native, lines: native.lines.filter(other => other !== l) }), undefined, l.text);
  }
  for (const extra of [line("EUR1.20", 281, 620), line("CASH", 975, 100), line("1.00", 990, 740)]) {
    assert.equal(reconstructAndroidPriceColumn({ ...native, lines: [...native.lines, extra] }), undefined, extra.text);
  }
  const moved = structuredClone(native);
  moved.lines[4] = line("EURO.62", 345, 740);
  assert.equal(reconstructAndroidPriceColumn(moved), undefined);
});

function decimalTable() {
  const native = table(french);
  native.lines = [
    ...native.lines.slice(0, 3),
    line("#0RANGE", 280, 100), line("0.500 X", 340, 300), line("2.00", 340, 460), line("1.00", 340, 740),
    line("#Pears", 400, 100), line("0.58 X 5.00", 460, 300), line("2.90", 460, 740),
    ...table([...french.slice(0, 4), [], [], ...french.slice(4)]).lines.slice(7),
  ];
  return native;
}

test("decimal continuations check each price without inventing a weight or losing zero confidence", () => {
  const native = decimalTable();
  native.lines[5]!.elements[0]!.confidence = 0;
  native.lines.reverse();
  const original = structuredClone(native);
  assert.equal(reconstructAndroidPriceColumn(native, 18), undefined);
  const column = reconstructAndroidPriceColumn(native, 19);
  assert.ok(column?.reviewable);
  const draft = buildAndroidColumnReview(column.result, column.priceColumn, "test", "2026-01-01T12:00:00Z");
  assert.deepEqual(draft.lines.map(l => [l.rawText, l.paidAmount.minor, l.acquisitionQuantity]), [
    ["#0RANGE", 100, undefined], ["#Pears", 290, undefined], ["AVANTAGE PRIX D'AMI 3%", -12, undefined],
  ]);
  assert.equal(draft.lines[0]!.confidence, 0);
  assert.equal(draft.lines[2]!.role, "discount");
  assert.deepEqual(native, original);
});

test("a balanced basket cannot excuse swapped charges, ambiguous formulas, payment labels or tax errors", () => {
  for (const changes of [
    [[6, "2.90"], [9, "1.00"]], [[5, "2.01"]], [[4, "0.500 kg X"]],
    [[5, "2.10"]], [[8, "0.581 X 5.00"]], [[3, "#0CARTE"]], [[7, "#TVA"]], [[11, "-0.11"]],
    [[15, "3.79"]], [[17, "3.59"]], [[20, "0.21"]],
  ] as const) {
    const native = decimalTable();
    for (const [index, text] of changes) {
      const box = native.lines[index]!.bounds!;
      native.lines[index] = line(text, box.top, box.left);
    }
    assert.equal(reconstructAndroidPriceColumn(native), undefined, JSON.stringify(changes));
  }
  for (const extra of [line("1.00", 345, 790), line("#Extra", 305, 120), line("TOTAL", 575, 100)]) {
    const native = decimalTable();
    native.lines.push(extra);
    assert.equal(reconstructAndroidPriceColumn(native), undefined);
  }
});

test("joined fixed prices need a distinct element and tilted VAT rows need matching displacement", () => {
  const native = decimalTable();
  const fixed = line("#Oil 75CL 1.00", 280, 100);
  fixed.elements[2]!.bounds = { ...fixed.bounds, left: 740, right: 772 };
  fixed.bounds.right = 772;
  native.lines.splice(3, 4, fixed);
  const vat = native.lines.find(l => l.text.startsWith("Tva 1"))!;
  const { top } = vat.bounds!;
  vat.corners = [{ x: 100, y: top + 4 }, { x: 204, y: top }];
  for (const cell of native.lines.filter(l => l.text === "0.20")) {
    Object.assign(cell, line(cell.text, cell.bounds!.top - 24, 740));
  }
  native.lines[native.lines.indexOf(vat) + 1] = line("3.58", top - 8, 460);
  const column = reconstructAndroidPriceColumn(native);
  assert.ok(column?.reviewable);
  const draft = buildAndroidColumnReview(column.result, column.priceColumn, "test", "2026-01-01T12:00:00Z");
  assert.equal(draft.lines[0]!.rawText, "#Oil 75CL");
  assert.equal(draft.lines[0]!.sourceRegion?.price?.x, 0.74);
  const crowded = structuredClone(native);
  crowded.lines[3]!.elements[2]!.bounds!.left = 175;
  assert.equal(reconstructAndroidPriceColumn(crowded), undefined);
  vat.corners = null;
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
});

test("mixed calculations and fixed promotions require independent row, discount and payment evidence", () => {
  const native = decimalTable();
  native.lines.splice(7, 3, line("#*Pears", 400, 100), line("2.90", 400, 740), line("(Prix Promotion)", 460, 100));
  for (const cell of native.lines) {
    const replacement = new Map([["-0.12", "-0.03"], ["3.78", "3.87"], ["3.58", "3.67"]]).get(cell.text);
    if (replacement) Object.assign(cell, line(replacement, cell.bounds!.top, cell.bounds!.left));
  }
  assert.equal(reconstructAndroidPriceColumn(native, 19), undefined);
  const column = reconstructAndroidPriceColumn(native, 20);
  assert.ok(column?.reviewable);
  const draft = buildAndroidColumnReview(column.result, column.priceColumn, "test", "2026-01-01T12:00:00Z");
  assert.deepEqual(draft.lines.map(l => [l.role, l.paidAmount.minor, l.acquisitionQuantity]), [
    ["stock", 100, undefined], ["stock", 290, undefined], ["discount", -3, undefined],
  ]);
  for (const [index, cell] of [
    [7, line("#Pears", 400, 100)], [8, line("2.90", 352, 740)], [9, line("(Prix Promotion)", 340, 100)],
    [15, line("3.86", 670, 740)], [5, line("2.01", 340, 460)],
  ] as const) {
    const changed = structuredClone(native);
    changed.lines[index] = cell;
    assert.equal(reconstructAndroidPriceColumn(changed, 20), undefined);
  }
});
