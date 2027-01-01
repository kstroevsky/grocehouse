import assert from "node:assert/strict";
import test from "node:test";
import { readAndroidPaymentEvidence, readAndroidSavings, readAndroidItemPairs, readAndroidReceiptTotal, requiresTotalLayout, taggedEuroColumn } from "../androidReceiptTotal.js";
import { reconstructAndroidPriceColumn } from "../androidPriceColumn.js";
import type { NativeReceiptOcrResult } from "../receiptOcr.js";

function box(text: string, top: number, left: number, width = 120) {
  return { id: top + "-" + left, text, elements: [], confidence: 1,
    bounds: { left, top, right: left + width, bottom: top + 36 } };
}

function page(...lines: NativeReceiptOcrResult["lines"]): NativeReceiptOcrResult {
  return { imageWidth: 1000, imageHeight: 1000, coordinateSystem: "mlkit-image-pixels", rotationDegrees: 0, lines };
}

test("aligned printed totals preserve explicit currency and do not assume one from language", () => {
  for (const [label, amount, minor, currency] of [
    ["YHTEENSÄ", "20,22", 2022, undefined],
    ["YHTEENSA", "35, 16", 3516, undefined],
    ["Att betala", "468,30", 46830, undefined],
    ["TOTAAL", "75.12", 7512, undefined],
    ["SUMA PLN", "117,57", 11757, "PLN"],
    ["TOTAL ()", "82,04", 8204, undefined],
    ["TOTAL B/", "4,00", 400, undefined],
    ["À payer", "€8,15", 815, "EUR"],
    ["Totale", "12,45 EUR", 1245, "EUR"],
    ["Total:", "£7.22", 722, "GBP"],
  ] as const) {
    const native = page(box("Subtotal", 410, 100), box("100,00", 410, 760),
      box(label, 520, 100), box(amount, 512, 760), box("TOTAL TVA", 600, 100), box("1,99", 600, 760));
    const total = readAndroidReceiptTotal(native);
    assert.equal(total?.minor, minor, label);
    assert.equal(total?.currency, currency, label);
    assert.equal(reconstructAndroidPriceColumn(native), undefined);
  }
});

test("no total from a subtotal, tax, competing labels, displaced payment or conflicting currency", () => {
  const total = box("Total", 530, 100);
  const price = box("7.23", 530, 770);
  for (const native of [
    page(box("Subtotal", 530, 100), price), page(box("Total TVA", 530, 100), price),
    page(box("TOTAL UNITATS", 530, 100), price), page(total, price, box("6,33", 530, 560)),
    page(total, box("Card", 580, 100), box("7.23", 580, 770)),
    page(total, box("E7.23", 530, 770)), page(total, box("7.2B", 530, 770)),
    page(box("SUMA PLN", 530, 100), box("€7.23", 530, 770)),
    page(box("Summe", 530, 100), price, box("Coupon", 570, 100), box("SUMME €", 610, 100), box("6.23", 610, 770)),
  ]) assert.equal(readAndroidReceiptTotal(native), undefined);
});

test("the euro column needs all item pairs and a separate matching electronic payment", () => {
  const lines = [
    box("VAT: AB123", 150, 100), box("Eggs", 245, 100), box("€6.59", 245, 760),
    box("Hummus", 310, 100), box("€0.64", 310, 760), box("Total:", 390, 100), box("E7.23", 380, 760),
    box("VAT ANALYSIS", 460, 100), box("7.23", 580, 520), box("Paid by:", 720, 100),
    box("EFT", 718, 420), box("€7.23", 716, 760),
  ];
  const native = page(...lines);
  const before = structuredClone(native);
  assert.equal(requiresTotalLayout(native.lines), true);
  assert.equal(reconstructAndroidPriceColumn(native, 7), undefined);
  const column = reconstructAndroidPriceColumn(native, 8);
  assert.equal(column?.reviewable, true);
  assert.deepEqual(column?.result.observations.filter(o => o.totalRecovery).map(o => o.text), ["7.23"]);
  assert.deepEqual(native, before);
  for (const [index, replacement] of [
    [0, "Other"], [1, "Voucher"], [2, "6.59"], [3, "Deposit"], [4, "€0.63"], [6, "E7.24"],
    [7, "VAT"], [9, "Refund"], [10, "CARD"], [11, "€7.22"], [11, "7.23"],
  ] as const) {
    const changed = structuredClone(native);
    changed.lines[index]!.text = replacement;
    assert.equal(reconstructAndroidPriceColumn(changed), undefined, replacement);
  }
  for (const extra of [box("€0.64", 310, 600), box("Coupon", 350, 100), box("SUMME", 630, 100),
    box("EFT", 810, 410), box("€7.23", 718, 600), box("£10", 120, 600)]) {
    assert.equal(reconstructAndroidPriceColumn(page(...lines, extra)), undefined, extra.text);
  }
  lines[3]!.bounds.top = 245;
  lines[3]!.bounds.bottom = 281;
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
});

test("partial suggestions require both projected and original rows to agree", () => {
  const skew = {
    ...box("Yogurt", 440, 100, 200),
    corners: [{ x: 100, y: 448 }, { x: 300, y: 440 }],
  };
  const labels = [
    box("Milk", 190, 100), box("Tea", 255, 100), box("Total", 760, 100),
  ];
  const prices = [box("1,00", 190, 760), box("1,00", 255, 760), box("9,00", 760, 760)];
  const native = page(...prices.reverse(), ...labels, box("Tomato", 340, 100),
    box("1,10", 349, 500), box("2,20", 342, 760), box("Summe [3]", 550, 100), box("8,00", 550, 760));
  native.lines.push(skew, box("1,49", 414, 760), box("2,29", 450, 760));
  assert.deepEqual(readAndroidItemPairs(native).map(p => [p.name.text, p.minor]), [["Milk", 100], ["Tea", 100]]);
  assert.equal(taggedEuroColumn(native), undefined);
  native.lines.push(box("Rival", 193, 340));
  assert.deepEqual(readAndroidItemPairs(native), []);
});

test("cash review preserves identical rows and requires an item count and independent change", () => {
  const native = page(box("EUR", 120, 760), box("Tea", 200, 100), box("1,99 A", 205, 760),
    box("Tea", 270, 100), box("1.99 A", 275, 760), box("Posten: 2", 335, 100),
    box("SUMME", 400, 100), box("3,98", 405, 760),
    box("Bar", 450, 100), box("5,08", 451, 760), box("Rückgeld", 490, 100),
    box("Bar", 540, 100), box("1,10", 543, 760));
  const original = structuredClone(native);
  assert.equal(reconstructAndroidPriceColumn(native, 8), undefined);
  const column = reconstructAndroidPriceColumn(native, 9);
  assert.equal(column?.reviewable, true);
  assert.equal(column?.result.observations.filter(o => o.text === "Tea").length, 2);
  assert.deepEqual(native, original);
  for (const [index, text] of [[5, "Posten: 1"], [8, "Karte"], [9, "5,07"], [10, "Other"], [12, "1,11"]] as const) {
    const changed = structuredClone(native);
    changed.lines[index]!.text = text;
    assert.equal(taggedEuroColumn(changed), undefined, text);
  }
  // An extra payment, a lost price or a second label cannot be discarded.
  for (const extra of [box("2,50", 505, 750), box("Coupon", 315, 100), box("USD", 75, 710)]) {
    assert.equal(taggedEuroColumn({ ...original, lines: [...original.lines, extra] }), undefined);
  }
});

test("a balanced sum cannot rescue crossed or competing item rows", () => {
  const native = page(box("EUR", 110, 760), box("Milk", 200, 100), box("1,25 A", 200, 760),
    box("Tea", 265, 100), box("2,50 A", 265, 760),
    box("SUMME", 440, 100), box("EUR", 440, 500), box("3,75", 440, 760),
    box("Geg. VISA", 510, 100), box("EUR", 510, 500), box("3,75", 510, 760));
  assert.equal(taggedEuroColumn(native)?.reviewable, true);
  const moved = structuredClone(native);
  moved.lines[4]!.bounds = { ...moved.lines[2]!.bounds! };
  assert.equal(taggedEuroColumn(moved), undefined);
  native.lines[10]!.text = "3,76";
  assert.equal(taggedEuroColumn(native), undefined);
});

test("only distinct damaged price rows in the same local column warn about an otherwise valid price", () => {
  const clean = [
    box("Milk", 300, 100), box("1,88 A", 300, 750),
    box("Tea", 650, 100), box("2,49 B", 650, 750),
    box("Total", 760, 100), box("9,99", 760, 750),
  ];
  const first = box("0,9$ A", 225, 750);
  const second = box("2,8E *B", 375, 755);
  const input = page(...clean, first, second);
  const original = structuredClone(input);
  assert.deepEqual(readAndroidItemPairs(input).map(({ name, minor, unclearPrice }) =>
    [name.text, minor, unclearPrice]), [["Milk", 188, true], ["Tea", 249, false]]);
  assert.deepEqual(input, original);
  for (const extra of [
    box("2,8E A", 226, 754), // duplicate on the same row
    box("2,8E A", 375, 580), // another column
    box("2,8E A", 460, 750), // outside the local window
    box("2,89 A", 375, 750), box("2,8% A", 375, 750), box("2,8€ A", 375, 750),
  ]) {
    const pairs = readAndroidItemPairs(page(...clean, first, extra));
    assert.deepEqual(pairs.map(p => p.unclearPrice), [false, false]);
  }
});

test("international total hints stay independent of the authoritative layout", () => {
  for (const [label, amount, minor] of [
    ["Total Amount:", "35. 22", 3522], ["TOTAL...", "20.66", 2066],
    ["TOTALE COMPLESSIVO", "19,35", 1935], ["Total Neto", "718.02", 71802],
    ["Totalt (1 Artikkel )", "105.00", 10500], ["ATT BETALA ( 13 ARTIKLAR )", "400,23", 40023],
    ["NET TTC", "71,67 €", 7167], ["TOTAL (E)", "82,04", 8204],
  ] as const) {
    const native = page(box(label, 600, 100), box(amount, 610, 700));
    assert.equal(readAndroidReceiptTotal(native), undefined);
    const hint = readAndroidReceiptTotal(native, "preview");
    assert.equal(hint?.minor, minor, label);
    assert.equal(hint?.currency, amount.endsWith("€") ? "EUR" : undefined);
    assert.equal(reconstructAndroidPriceColumn(native, 10), undefined);
    native.lines.push(box("TOTAL", 720, 100), box("1,00", 720, 700));
    assert.equal(readAndroidReceiptTotal(native, "preview"), undefined);
  }
  for (const label of ["TOTAL TAX", "TOTAL SAVINGS", "TOTAL TVA", "Total Qty:", "TOTAL HT", "TOTAL UNITATS14"]) {
    assert.equal(readAndroidReceiptTotal(page(box(label, 600, 100), box("8.22", 605, 700)), "preview"), undefined);
  }
});

test("inline PLN total requires separated element boxes and does not change the evidence", () => {
  const native = page(box("SUMA PLN 64,46", 510, 100, 800));
  const line = native.lines[0]!;
  line.elements = [box("SUMA", 510, 100), box("PLN", 510, 270), box("64,46", 510, 780)];
  const before = structuredClone(native);
  const hint = readAndroidReceiptTotal(native, "preview");
  assert.equal(hint?.minor, 6446);
  assert.equal(hint?.currency, "PLN");
  assert.equal(readAndroidReceiptTotal(native), undefined);
  assert.deepEqual(native, before);
  line.elements[2]!.bounds!.left = 400;
  assert.equal(readAndroidReceiptTotal(native, "preview"), undefined);
  line.elements[2]!.bounds!.left = 780;
  line.elements[2]!.text = "54,46";
  assert.equal(readAndroidReceiptTotal(native, "preview"), undefined);
});

test("split VAT heading permits one sideways divider mark only above a fully reconciled euro item block", () => {
  const native = page(box("VAT: AB123", 120, 100),
    box("Eggs", 245, 100), box("€6.59", 245, 760),
    box("Hummus", 310, 100), box("€0.64", 310, 760), box("Total:", 390, 100), box("€7.23", 380, 760),
    box("VAT", 466, 100), box("ANALYSIS", 460, 243), box("Paid by:", 720, 100),
    box("EFT", 718, 420), box("€7.23", 716, 760));
  const bounds = { left: 150, top: 200, right: 175, bottom: 207 };
  native.lines.push({ id: "mark", text: "i", bounds, confidence: 0.4,
    corners: [{ x: 150, y: 207 }, { x: 150, y: 200 }, { x: 175, y: 200 }, { x: 175, y: 207 }],
    elements: [{ id: "mark-token", text: "i", bounds, confidence: 0.4 }] });
  const original = structuredClone(native);
  assert.equal(reconstructAndroidPriceColumn(native, 9), undefined);
  assert.equal(reconstructAndroidPriceColumn(native, 10)?.reviewable, true);
  assert.deepEqual(native, original);
  for (const [i, text] of [[2, "€6.58"], [6, "E7.23"], [8, "SAVINGS"], [11, "€7.24"], [12, "1"]] as const) {
    const altered = structuredClone(native);
    altered.lines[i]!.text = text;
    if (i === 12) altered.lines[i]!.elements[0]!.text = text;
    assert.equal(reconstructAndroidPriceColumn(altered, 10), undefined, text);
  }
  const between = structuredClone(native);
  between.lines.at(-1)!.bounds = { ...bounds, top: 290, bottom: 297 };
  assert.equal(reconstructAndroidPriceColumn(between, 10), undefined);
  native.lines.at(-1)!.corners = null;
  assert.equal(reconstructAndroidPriceColumn(native, 10), undefined);
});

test("Italian guide keeps a single net amount and both source rows for each item discount", () => {
  const native = page(
    box("DESCRIZIONE", 100, 100), box("IVA", 100, 560), box("PREZZO", 100, 770),
    box("Latte", 180, 100), box("*VI", 181, 560), box("1,45", 184, 770),
    box("Melagrana", 240, 100), box("*VI", 241, 560), box("1,99", 244, 770),
    box("Sconto Articolo", 300, 160), box("-1,00", 304, 760, 130),
    box("Farina", 360, 100), box("1,00", 364, 770),
    box("TOTALE COMPLESSIVO", 460, 100), box("3,44", 466, 770),
    box("Totale Pagato", 590, 100), box("3,44", 598, 770),
  );
  const before = structuredClone(native);
  const pairs = readAndroidItemPairs(native);
  assert.deepEqual(pairs.map(p => [p.name.text, p.minor]), [["Latte", 145], ["Melagrana", 99], ["Farina", 100]]);
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
  assert.deepEqual(native, before);
  for (const [index, text] of [[1, "IVA EXTRA"], [9, "Discount"], [10, "1,00"], [10, "-0,99"],
    [14, "3,45"], [16, "4,44"]] as const) {
    const changed = structuredClone(native);
    changed.lines[index]!.text = text;
    assert.deepEqual(readAndroidItemPairs(changed), [], text);
  }
  const competing = structuredClone(native);
  competing.lines[12]!.bounds = { ...competing.lines[8]!.bounds! };
  assert.deepEqual(readAndroidItemPairs(competing), []);
  native.lines.push(box("0,35", 345, 560));
  assert.deepEqual(readAndroidItemPairs(native), []);
});

test("repeated euro rows remain distinct manual hints when the payment is missing", () => {
  const native = page(box("TEL: 123 456", 100, 100),
    box("4 SV MILK", 200, 100), box("€3.55", 196, 750),
    box("SV MILK", 260, 100), box("€3.55", 256, 750),
    box("Tea", 340, 100), box("€1.69", 336, 750),
    box("Total:", 440, 100), box("€8.79", 435, 750), box("VAT ANALYSIS", 510, 100));
  const pairs = readAndroidItemPairs(native);
  assert.deepEqual(pairs.map(p => p.minor), [355, 355, 169]);
  assert.equal(new Set(pairs.map(p => p.price.id)).size, 3);
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
  native.lines[8]!.text = "€8.78";
  assert.ok(!readAndroidItemPairs(native).some(p => p.name.text === "4 SV MILK"));
});

test("a standalone inline total cannot turn tax lines into purchase hints", () => {
  const native = page(box("Sprzed. opod. PTU", 250, 100), box("15,99", 250, 760),
    box("Podatek PTU", 350, 100), box("5,55", 350, 760), box("SUMA PLN 64,46", 460, 100, 800));
  native.lines[4]!.elements = [box("SUMA", 460, 100), box("PLN", 460, 270), box("64,46", 460, 780)];
  assert.equal(readAndroidReceiptTotal(native, "preview")?.minor, 6446);
  assert.deepEqual(readAndroidItemPairs(native), []);
});

test("item reductions require separate signed charges, matching payment and one adjacent product", () => {
  const receipt = () => page(
    box("EUR", 100, 750),
    box("Pesto", 180, 100), box("1,99 AW", 185, 750),
    box("App Preis / Rabatt", 230, 100), box("-0,30", 234, 730),
    box("Pesto", 300, 100), box("1,99 AW", 303, 750),
    box("App Preis / Rabatt", 350, 100), box("-0,30", 353, 730),
    box("SUMME €", 450, 100), box("3,38", 454, 750),
    box("EC-Cash", 550, 100), box("3,38", 552, 750),
  );
  const input = receipt();
  const original = structuredClone(input);
  const pairs = readAndroidItemPairs(input);
  assert.deepEqual(pairs.map(p => [p.minor, p.price.text, p.adjustment?.minor, p.adjustment?.price.bounds.top]),
    [[169, "1,99 AW", -30, 234], [169, "1,99 AW", -30, 353]]);
  assert.deepEqual(input, original);
  assert.equal(reconstructAndroidPriceColumn(input), undefined);
  for (const [i, text] of [[4, "0,30"], [10, "3,39"], [12, "3,39"], [0, "USD"], [4, "-0,3O"]] as const) {
    const changed = receipt();
    changed.lines[i]!.text = text;
    assert.equal(readAndroidItemPairs(changed).some(p => p.adjustment), false, text);
  }
  for (const text of ["Basket Discounts:", "TOTAL SAVINGS", "MULTIBUY SAVINGS", "Alennus 20%"]) {
    const changed = receipt();
    changed.lines[3]!.text = text;
    assert.deepEqual(readAndroidItemPairs(changed).filter(p => p.adjustment).map(p => p.price.bounds.top), [303]);
  }
  const extra = receipt();
  extra.lines.push(box("Other label", 184, 310));
  assert.deepEqual(readAndroidItemPairs(extra).filter(p => p.adjustment).map(p => p.price.bounds.top), [303]);
});

test("Finnish percentage corroborates a printed discount and stacked reductions stay unresolved", () => {
  const receipt = page(
    box("EUR", 100, 750),
    box("Fruit", 200, 100), box("0,69", 202, 750),
    box("Alennus 20%", 250, 140), box("-0,14", 252, 740),
    box("Tea", 380, 100), box("2,00 B", 382, 750),
    box("YHTEENSÄ", 500, 100), box("2,55", 505, 750),
    box("Korttimaksu", 600, 100), box("2,55", 603, 750),
  );
  assert.equal(readAndroidItemPairs(receipt).find(p => p.adjustment)?.minor, 55);
  receipt.lines.push(box("Lidl Plus Rabatt", 300, 140), box("-0,10", 304, 740));
  receipt.lines[8]!.text = receipt.lines[10]!.text = "2,45";
  assert.ok(!readAndroidItemPairs(receipt).some(p => p.name.text === "Fruit"));
});

test("a reconciled subtotal, deposit or tax row cannot receive an item discount", () => {
  for (const text of ["Subtotal", "Zwischensumme", "VAT", "Pfand", "Deposit", "Basket savings"]) {
    const native = page(
      box("EUR", 100, 750), box(text, 200, 100), box("5,00", 200, 750),
      box("Preisvorteil", 250, 100), box("-1,00", 250, 740),
      box("Zu zahlen", 400, 100), box("4,00", 400, 750),
      box("Karte", 500, 100), box("4,00", 500, 750),
    );
    assert.equal(readAndroidItemPairs(native).length, 0, text);
  }
});

test("multibuy summary counts the saving once and never allocates the breakdown to a product", () => {
  const native = page(
    box("TOTAL", 350, 100), box("EUR18.33", 352, 740),
    box("MULTIBUY SAVINGS", 410, 100),
    box("TOTAL SAVINGS", 470, 100), box("-1.25", 474, 740),
    box("CC Spread", 530, 100), box("-1.25", 532, 740),
    box("TOTAL TO PAY", 600, 100), box("17.08", 605, 740),
    box("Debit Mastercard", 670, 100), box("17.08", 676, 740),
  );
  const before = structuredClone(native);
  const check = readAndroidSavings(native);
  assert.equal(check?.kind, "basket");
  assert.equal(check?.paidMinor, 1708);
  assert.deepEqual(check?.reductions.map(r => r.minor), [-125]);
  assert.deepEqual(readAndroidItemPairs(native), []);
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
  assert.deepEqual(native, before);
  for (const [i, text] of [[1, "18.33"], [2, "Discount"], [4, "1.25"], [6, "-1.26"],
    [8, "15.83"], [10, "17.09"], [10, "USD17.08"]] as const) {
    const changed = structuredClone(native);
    changed.lines[i]!.text = text;
    assert.equal(readAndroidSavings(changed), undefined, text);
  }
  native.lines.push(box("TOTAL SAVINGS", 720, 100));
  assert.equal(readAndroidSavings(native), undefined);
});

test("stacked price and loyalty reductions need distinct rows, matching savings and card totals", () => {
  const native = page(
    box("EUR", 100, 740),
    box("Spread", 180, 100), box("1,19 A", 182, 740),
    box("Preisvorteil", 240, 100), box("-0,04", 242, 740),
    box("Lidl Plus Rabatt", 300, 180), box("-0,12", 302, 740),
    box("Tea", 380, 100), box("1,00 B", 382, 740),
    box("Zu zahlen", 470, 100), box("2,03", 472, 740),
    box("Kreditkarte", 530, 100), box("2,03", 532, 740),
    box("Gesamter Preisvorteil", 610, 100), box("0,16", 612, 740),
  );
  const before = structuredClone(native);
  const check = readAndroidSavings(native);
  assert.equal(check?.kind, "stack");
  assert.equal(check?.gross.name.text, "Spread");
  assert.equal(check?.paidMinor, 103);
  assert.deepEqual(check?.reductions.map(r => r.minor), [-4, -12]);
  assert.ok(!readAndroidItemPairs(native).some(p => p.name.text === "Spread"));
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
  assert.deepEqual(native, before);
  for (const [i, text] of [[0, "USD"], [1, "Subtotal"], [1, "Pfand"], [3, "Coupon"], [4, "0,04"],
    [5, "Preisvorteil"], [6, "-0,1Z"], [8, "1,01 B"], [10, "2,04"], [12, "2,04"], [14, "0,15"]] as const) {
    const changed = structuredClone(native);
    changed.lines[i]!.text = text;
    assert.equal(readAndroidSavings(changed), undefined, text);
  }
  for (const extra of [box("Another item", 187, 300), box("0,04", 242, 600), box("Intervening", 270, 100)]) {
    assert.equal(readAndroidSavings({ ...native, lines: [...native.lines, extra] }), undefined);
  }
});

test("missing totals allow only consecutive, independently paired photo hints", () => {
  const header = box("EUR", 100, 760);
  const items = [box("123456 Milk", 200, 80), box("1,99 A", 202, 760),
    box("Tea", 248, 80), box("1,99 A", 250, 760), box("Bread", 296, 80), box("2,49 B", 298, 760)];
  const native = page(header, ...items.slice().reverse());
  const original = structuredClone(native);
  assert.deepEqual(readAndroidItemPairs(native).map(p => [p.name.text, p.price.id]),
    [["123456 Milk", "202-760"], ["Tea", "250-760"], ["Bread", "298-760"]]);
  assert.equal(readAndroidReceiptTotal(native, "preview"), undefined);
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
  assert.deepEqual(native, original);
  for (const lines of [
    items, [header, ...items.slice(2)], [header, ...items, box("EUR", 140, 760)],
    [header, ...items, box("GBP", 40, 100)], [header, ...items, box("SUMME", 370, 90)],
    [header, ...items, box("VAT", 155, 90)], [header, ...items, box("Other", 247, 230)],
    [header, ...items, box("3,49 A", 251, 610)], [header, ...items, box("Lidl Plus Rabatt", 340, 90)],
    [header, ...items, box("-0,20", 342, 760)],
    ...["Pfand", "Storno", "Coupon", "Preisvorteil"].map(text =>
      [header, ...items.slice(0, 2), box(text, 248, 80), ...items.slice(3)]),
  ]) assert.deepEqual(readAndroidItemPairs(page(...lines)), [], lines.map(l => l.text).join(" "));
  const damaged = page(header, ...items, box("2,4X A", 345, 760), box("1,4X A", 392, 760));
  assert.deepEqual(readAndroidItemPairs(damaged).map(p => p.unclearPrice), [false, true, true]);
});

test("repeated count calculations locate the original strips and a single quantity reduction", () => {
  const lines = [
    box("EUR", 40, 760),
    box("Oats", 100, 80), box("2 x 1,39", 145, 115), box("2,78 A", 145, 760),
    box("Milk", 190, 80), box("1,49 A", 190, 760),
    box("Prawns", 235, 80), box("2 X 6,49", 280, 115), box("12,98 A", 280, 750),
    box("Lime", 325, 80), box("1,99 B", 325, 760),
    box("Vegetables", 370, 80), box("2 X 4,49", 415, 115), box("8,98 A", 415, 760),
    box("Mengenvorteil", 460, 115), box("-3,00", 460, 750),
    box("Salad", 505, 80), box("1,99 A", 505, 760), box("$PAR HERBS", 550, 80),
  ];
  const native = page(...lines.slice().reverse());
  const original = structuredClone(native);
  const pairs = readAndroidItemPairs(native);
  assert.deepEqual(pairs.map(p => [p.name.text, p.quantity?.calculation.text, p.minor]), [
    ["Oats", "2 x 1,39", 278], ["Prawns", "2 X 6,49", 1298], ["Vegetables", "2 X 4,49", 898],
  ]);
  assert.equal(pairs[2]?.price, lines[13]);
  assert.equal(pairs[2]?.quantity?.possibleReduction?.price, lines[15]);
  assert.ok(pairs.every(p => !p.adjustment));
  assert.equal(readAndroidReceiptTotal(native, "preview"), undefined);
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
  assert.deepEqual(native, original);

  for (const [from, to] of [
    ["2 X 4,49", "3 X 4,49"], ["2,78 A", "2,79 A"], ["12,98 A", "12,98"],
    ["Vegetables", "Pfand"], ["Vegetables", "Subtotal"], ["Mengenvorteil", "Basket discount"],
    ["-3,00", "3,00"], ["-3,00", "-8,98"], ["-3,00", "-0,00"], ["$PAR HERBS", "$3.99"],
  ] as const) {
    const changed = lines.map(l => l.text === from ? { ...l, text: to } : l);
    assert.deepEqual(readAndroidItemPairs(page(...changed)), [], to);
  }
  for (const extra of [box("Tea", 370, 260), box("4,49", 416, 560),
    box("-0,50", 480, 750), box("Coupon", 480, 110), box("GBP", 20, 750)]) {
    assert.deepEqual(readAndroidItemPairs(page(...lines, extra)), [], extra.text);
  }
  assert.deepEqual(readAndroidItemPairs(page(...lines.slice(0, 16))), []);

  // Three clean calculations remain. Reject only the ambiguous fourth
  // match even though the receipt still meets the minimum row count.
  const more = [box("Rice", 610, 80), box("3 x 1,20", 655, 115), box("3,60 A", 655, 760),
    box("Bread", 700, 80), box("1,50 A", 700, 760)];
  for (const extra of [box("Tea", 370, 260), box("4,49", 416, 560),
    box("-0,50", 480, 750), box("Coupon", 480, 110)]) {
    const surviving = readAndroidItemPairs(page(...lines, ...more, extra));
    assert.deepEqual(surviving.map(p => p.name.text), ["Oats", "Prawns", "Rice"]);
    assert.ok(surviving.every(p => !p.quantity?.possibleReduction));
  }
});

test("French article counts and amounts payable are preview-only and need an isolated price", () => {
  for (const [label, amount, minor, currency] of [
    ["TOTAL À PAYER", "38.95€", 3895, "EUR"],
    ["TOTAL A PAYER (EUR)", "12.10", 1210, "EUR"],
    ["Total 9 articles", "12.10", 1210, undefined],
    ["TOTAL 10 Article(s)", "30,76 €", 3076, "EUR"],
  ] as const) {
    const native = page(box(label, 600, 100, 310), box(amount, 610, 700));
    const original = structuredClone(native);
    const hint = readAndroidReceiptTotal(native, "preview");
    assert.equal(hint?.minor, minor);
    assert.equal(hint?.currency, currency);
    assert.equal(readAndroidReceiptTotal(native), undefined);
    assert.equal(requiresTotalLayout(native.lines), false);
    assert.equal(reconstructAndroidPriceColumn(native), undefined);
    assert.deepEqual(readAndroidItemPairs(native), []);
    assert.deepEqual(native, original);
    for (const extra of [box("Milk", 609, 430), box("1,49", 609, 550), box("TOTAL", 800, 100)]) {
      assert.equal(readAndroidReceiptTotal({ ...native, lines: [...native.lines, extra] }, "preview"), undefined);
    }
  }
  const hint = (...lines: ReturnType<typeof box>[]) => readAndroidReceiptTotal(page(...lines), "preview");
  assert.equal(hint(box("11 ARTICLE(S)", 600, 40), box("TOTAL A PAYER", 600, 350), box("38.95€", 601, 700))?.minor, 3895);
  assert.equal(hint(box("TOTAL A PAYER (EUR)", 600, 100), box("£12.10", 600, 700)), undefined);
  assert.equal(hint(box("TOTAL 16 ARTICLES", 600, 100), box("1.49", 580, 700), box("39.26", 640, 700)), undefined);
  assert.equal(hint(box("TOTAL 10 Article(s)", 600, 100), box("3076 €", 600, 700)), undefined);
});

test("Montant dû requires an independent agreeing payment without inferring digits from tender", () => {
  const hint = (price: string, ...payment: ReturnType<typeof box>[]) =>
    readAndroidReceiptTotal(page(box("Montant dû", 550, 100), box(price, 551, 730), ...payment), "preview");
  const card = box("CB SANS CONTACT", 630, 100), paid = box("23,83 EUR", 630, 730);
  assert.equal(hint("23,83 EUR", card, paid)?.minor, 2383);
  assert.equal(hint("23,83 EUR", card), undefined);
  for (const text of ["2,83 EUR", "28,83 EUR", "23,83"]) assert.equal(hint(text, card, paid), undefined);
  assert.equal(hint("23,83 EUR", box("ESPECES", 630, 100), paid), undefined);
  assert.equal(hint("23,83 EUR", card, paid, box("CB EMV", 710, 100)), undefined);
  assert.equal(hint("23,83 EUR", card, paid, box("1,00 EUR", 630, 510)), undefined);
  assert.equal(hint("23,83 EUR", box("CB EMV", 520, 100), box("23,83 EUR", 520, 730)), undefined);
});

test("French preview withholds a conflicting tender or a shifted pre-tax price without substituting a value", () => {
  const hint = (...lines: ReturnType<typeof box>[]) =>
    readAndroidReceiptTotal(page(box("À payer", 500, 100), ...lines), "preview");
  const price = box("6,69", 501, 740);
  const card = box("Carte", 650, 100);
  assert.equal(hint(price, card, box("5,69", 651, 740)), undefined);
  assert.equal(hint(price, card, box("6,69", 651, 740))?.minor, 669);
  assert.equal(hint(price, card, box("-6,69", 651, 740)), undefined);
  assert.equal(hint(box("20,39 €", 459, 740), box("19,10 €", 491, 740), box("Total HT", 540, 100)), undefined);
  for (const voucher of ["-9,29", "9,29"]) {
    const split = [box("Titres Restaurant", 600, 100), box(voucher, 601, 740), card, box("2,13", 651, 740)];
    assert.equal(hint(box("11,42", 500, 740), ...split)?.minor, 1142);
    assert.equal(hint(box("11,43", 500, 740), ...split), undefined);
  }
});

test("a conflicting card amount also blocks a newly supported French total", () => {
  const receipt = page(box("Total à payer", 500, 60), box("6,69", 501, 730),
    box("Carte", 650, 100), box("5,69", 651, 730));
  assert.equal(readAndroidReceiptTotal(receipt, "preview"), undefined);
  assert.equal(readAndroidReceiptTotal(receipt), undefined);
});

function taggedCharge(text: string, top: number) {
  const price = box(text, top, 720, 210);
  return { ...price, elements: text.split(" ").map((word, i) => box(word, top, 720 + i * 70, 65)) };
}

test("recovery treats repeated currency and tax suffixes as one charge only within the product column", () => {
  const lines = [
    box("Mayonnaise", 180, 90), taggedCharge("2,44 EUR A", 182),
    box("Hummus", 240, 90), taggedCharge("2,07 EUR A", 242),
    box("Banane 5 fruits", 300, 90), taggedCharge("1,29 EUR B", 302),
    box("MONTANT DU", 550, 90), box("5,80 EUR", 552, 730),
    box("CB EMV", 610, 90), box("5,80 EUR", 612, 730),
    box("TVA", 670, 90), taggedCharge("0,25 EUR A", 672),
  ];
  const native = page(...lines.slice().reverse());
  const before = structuredClone(native);
  const pairs = readAndroidItemPairs(native, "recovery");
  assert.deepEqual(pairs.map(p => [p.name.text, p.minor]), [["Mayonnaise", 244], ["Hummus", 207], ["Banane 5 fruits", 129]]);
  assert.equal(pairs[0]?.price, lines[1]);
  assert.deepEqual(readAndroidItemPairs(native), []);
  assert.equal(reconstructAndroidPriceColumn(native), undefined);
  assert.deepEqual(native, before);
  for (const extra of [box("Tea", 240, 230), box("2,07", 240, 500), box("EUR", 155, 730),
    box("USD", 130, 130), box("REMISE", 347, 100), box("-0,10", 350, 720)]) {
    assert.deepEqual(readAndroidItemPairs(page(...lines, extra), "recovery"), [], extra.text);
  }
  for (const price of ["2,07 EUR HT", "2,07 EUR/kg", "2,07 EUR A 5%", "2,07 GBP A", "2,08 EUR A"]) {
    const changed = [...lines];
    changed[3] = taggedCharge(price, 242);
    assert.deepEqual(readAndroidItemPairs(page(...changed), "recovery"), [], price);
  }
  const shifted = structuredClone(native);
  shifted.lines.find(l => l.text === "2,07 EUR A")!.elements[2]!.bounds = box("A", 302, 860).bounds;
  assert.deepEqual(readAndroidItemPairs(shifted, "recovery"), []);
});

test("tax, tender, unit calculations and savings cannot become products in a valid tagged column", () => {
  for (const [currency, end] of [["GBP", "Subtotal"], ["€", "Za platiti"]] as const) {
    const lines = [
      box(currency, 100, 740), box("416770 MILK", 200, 80), taggedCharge("1.65 A", 200),
      box("1 Mineral Water 6x330ml", 260, 80), taggedCharge("2.50 B", 260),
      box("Carrots 500g", 320, 80), taggedCharge("1.65 C", 320),
      box(end, 650, 90), box("9.00", 650, 740),
      box("Milk", 740, 80), taggedCharge("1.65 A", 740),
    ];
    const expected = ["416770 MILK", "1 Mineral Water 6x330ml", "Carrots 500g"];
    for (const label of ["VAT", "PDV", "UW VOORDEEL", "INCL.HEF.SUP", "1 Carte", "BANKPAS",
      "CASH", "Paid", "POPUST", "Unit price", "1 x 1,20", "0,500 kg x 2,40", currency + "/kg", "1 KG X"]) {
      const pairs = readAndroidItemPairs(page(...lines, box(label, 470, 80), taggedCharge("1.20 A", 470)), "recovery");
      assert.deepEqual(pairs.map(p => p.name.text), expected, label);
    }
    assert.deepEqual(readAndroidItemPairs(page(...lines, box("Total HT", 470, 80), taggedCharge("1.20 A", 470)), "recovery"), []);
    assert.deepEqual(readAndroidItemPairs(page(...lines.slice(1)), "recovery"), []);
  }
});

test("v11 requires a complete counted euro block, independent payment and unambiguous original rows", () => {
  const token = (text: string, top: number, left: number) => {
    const words = text.split(" ");
    return { ...box(text, top, left, words.length * 40), elements: words.map((word, i) => box(word, top, left + i * 40, 35)) };
  };
  const lines = [
    token("Shop", 40, 100),
    token("Oil", 160, 100), token("2,44 EUR A", 162, 740),
    token("Hummus", 220, 100), token("2,07 EUR B", 222, 740),
    token("Fruit", 280, 100), token("1,29 EUR A", 282, 740),
    token("MONTANT DÛ", 350, 100), token("5,80 EUR", 352, 770),
    token("TRD EDENRED", 410, 100), token("5,80 EUR", 412, 770),
    token("Nombre d'articles vendus= 3", 475, 100),
    token("TOTAL ELIGIBLE TRD", 540, 100), token("5,80 EUR", 542, 770),
    token("A RENDRE", 600, 100), token("0,00 EUR", 602, 770),
    token("ESPECES", 660, 100), token("0,00 EUR", 662, 770),
    token("RECAPITULATIF TVA", 750, 100),
  ];
  lines[2]!.elements[0]!.confidence = 0;
  const native = page(...lines.slice().reverse());
  const before = structuredClone(native);
  assert.equal(requiresTotalLayout(native.lines, 10), false);
  assert.equal(requiresTotalLayout(native.lines, 11), true);
  assert.equal(reconstructAndroidPriceColumn(native, 10), undefined);
  const review = reconstructAndroidPriceColumn(native, 11);
  assert.equal(review?.reviewable, true);
  assert.deepEqual(review?.result.observations.map(o => o.text),
    ["Oil", "2,44", "Hummus", "2,07", "Fruit", "1,29", "SUMME", "5,80"]);
  assert.ok(review && "storeName" in review);
  assert.equal(review.storeName, "Unknown store");
  const branded = reconstructAndroidPriceColumn(page(token("Intermarché", 10, 100),
    token("INTERMARCHE CENTRE", 60, 100), ...lines.slice(1)));
  assert.ok(branded && "storeName" in branded);
  assert.equal(branded.storeName, "Intermarché");
  assert.equal(review?.result.observations[1]?.confidence, 0);
  assert.equal(review?.result.observations.at(-1)?.totalRecovery, true);
  assert.deepEqual(native, before);
  for (const [index, text] of [
    [1, "TVA"], [1, "Remise"], [1, "Consigne"], [1, "Oil 2 x 3"], [1, "CARTE"],
    [2, "2,44 EUR HT"], [2, "2,44 GBP A"], [2, "2,43 EUR A"], [6, "1,29"],
    [8, "5,79 EUR"], [9, "TOTAL ELIGIBLE TRD"], [10, "5,79 EUR"], [11, "Nombre d'articles vendus= 2"],
    [13, "5,70 EUR"], [15, "1,00 EUR"], [17, "5,80 EUR"],
  ] as const) {
    const changed = lines.slice();
    const b = lines[index]!.bounds;
    changed[index] = token(text, b.top, b.left);
    assert.equal(reconstructAndroidPriceColumn(page(...changed)), undefined, text);
  }
  for (const extra of [token("Missing", 130, 120), token("1,00 EUR A", 40, 730),
    token("2 x 1,22", 196, 160), token("0,100 kg", 270, 350), token("-0,50", 320, 740),
    token("SUMME", 800, 100), token("CB EMV", 800, 100), token("1,00 EUR A", 820, 740)]) {
    assert.equal(reconstructAndroidPriceColumn(page(...lines, extra)), undefined, extra.text);
  }
  for (const index of [1, 2, 7, 8, 9, 10, 11]) {
    assert.equal(reconstructAndroidPriceColumn(page(...lines.filter((_, i) => i !== index))), undefined);
  }
  const tied = lines.slice();
  tied[4] = token("2,07 EUR B", 163, 740);
  assert.equal(reconstructAndroidPriceColumn(page(...tied)), undefined);
  const conflicting = structuredClone(lines);
  conflicting[4]!.elements[0]!.text = "2,44";
  assert.equal(reconstructAndroidPriceColumn(page(...conflicting)), undefined);
});

test("payment comparison returns photo rows across languages without creating a column", () => {
  for (const [label, tender] of [
    ["YHTEENSÄ", "Korttimaksu"], ["Total CHF", "Visa"], ["Total", "Tarjetas"],
    ["TOTALE COMPLESSIV0", "Pagamento elettronico"], ["Zu zahlen", "Kreditkarte"],
    ["RESTE A PAYER", "CARTE"], ["TO TA L", "Debit Card"],
  ]) {
    const native = page(box(label!, 540, 80), box("14,00", 565, 750), box(tender!, 650, 80), box("14.00", 674, 750));
    const original = structuredClone(native);
    const evidence = readAndroidPaymentEvidence(native);
    assert.deepEqual(evidence?.map(p => [p.name.text, p.price.text]), [[label, "14,00"], [tender, "14.00"]]);
    assert.equal(reconstructAndroidPriceColumn(native, 20), undefined);
    assert.deepEqual(native, original);
  }
});

test("payment rows must be unique, compatible and agree with any separate amount due", () => {
  const receipt = page(box("AMOUNT DUE", 420, 80), box("2.50", 420, 750), box("TOT AL", 510, 80),
    box("2.50", 510, 750), box("Debit Card", 630, 80), box("$ 2.50", 630, 750));
  assert.equal(readAndroidPaymentEvidence(receipt)?.length, 2);
  for (const [index, cell] of [
    [1, box("2.49", 420, 750)], [3, box("€2.50", 510, 750)], [3, box("2.50", 540, 750)],
    [4, box("CASH", 630, 80)], [5, box("$ 2.51", 630, 750)], [5, box("2.50", 630, 340)],
  ] as const) {
    const changed = structuredClone(receipt);
    changed.lines[index] = cell;
    assert.equal(readAndroidPaymentEvidence(changed), undefined);
  }
  for (const extra of [box("2.50", 625, 520), box("TOTAL", 720, 80), box("CHANGE", 720, 80), box("Visa", 880, 80)]) {
    assert.equal(readAndroidPaymentEvidence(page(...receipt.lines, extra)), undefined);
  }
});

test("split and misread headings require independent payment evidence for display only", () => {
  for (const [label, amount, card, paid, currency] of [
    ["TO TA L", "17.16", "Credi t/Debi t", "$ 17.16", "$"],
    ["TOTALE COMPLESSIV0", "17,16", "Pagamento elettronico", "17,16", undefined],
    ["SUNNE [4]", "17,16", "Kartenzah lung EUR", "17.16", "EUR"],
    ["Sumne", "17,16", "Kartenzahlung", "17,16", undefined],
    ["Total CHF", "17.16", "Visa", "17,16", "CHF"],
  ] as const) {
    const native = page(box(label, 520, 80), box(amount, 520, 750), box(card, 630, 80), box(paid, 630, 750));
    const original = structuredClone(native);
    const hint = readAndroidReceiptTotal(native, "preview");
    assert.equal(hint?.minor, 1716, label);
    assert.equal(hint?.currency, currency);
    assert.equal(hint?.amount, native.lines[1]);
    assert.equal(readAndroidReceiptTotal(native), undefined);
    assert.equal(reconstructAndroidPriceColumn(native, 20), undefined);
    assert.deepEqual(readAndroidItemPairs(native, "recovery"), []);
    assert.deepEqual(native, original);
    for (const extra of [box("17,16", 521, 430), box("TOTAL", 720, 80), box("CASH", 705, 80)]) {
      assert.equal(readAndroidReceiptTotal(page(...native.lines, extra), "preview"), undefined);
    }
    native.lines[3] = box("17.15", 630, 750);
    assert.equal(readAndroidReceiptTotal(native, "preview"), undefined);
    native.lines.pop();
    assert.equal(readAndroidReceiptTotal(native, "preview"), undefined);
  }
});

test("zero returned cash can accompany a card payment but never cover a difference", () => {
  const native = page(box("Tota1", 410, 80), box("4,50€", 410, 750),
    box("RESTE A PAYER", 510, 80), box("4,50€", 510, 750),
    box("CB EMV", 610, 80), box("4,50€", 610, 750), box("Rendu (ESPECES)", 680, 80), box("0,00€", 680, 750));
  assert.equal(readAndroidReceiptTotal(native, "preview")?.minor, 450);
  assert.equal(readAndroidPaymentEvidence(native), undefined);
  for (const [index, cell] of [[1, box("4,51€", 410, 750)], [5, box("$ 4.50", 610, 750)],
    [7, box("0,10€", 680, 750)], [7, box("0,00 CHF", 680, 750)]] as const) {
    const changed = structuredClone(native);
    changed.lines[index] = cell;
    assert.equal(readAndroidReceiptTotal(changed, "preview"), undefined);
  }
});

test("a bilingual total is a single photo hint with no inferred currency", () => {
  const native = page(box("TOTA(A)L", 600, 80), box("73,94", 609, 750));
  assert.equal(readAndroidReceiptTotal(native), undefined);
  assert.equal(readAndroidReceiptTotal(native, "preview")?.minor, 7394);
  assert.equal(readAndroidReceiptTotal(native, "preview")?.currency, undefined);
  assert.equal(readAndroidPaymentEvidence(native, "preview")?.length, 1);
  assert.equal(readAndroidPaymentEvidence(native), undefined);
  for (const extra of [box("ARRONDI", 700, 80), box("74,00", 710, 750), box("TOTA(A)L", 400, 80),
    box("4,00", 604, 470), box("Total", 460, 80)]) {
    assert.equal(readAndroidReceiptTotal(page(...native.lines, extra), "preview"), undefined);
  }
});

test("the repeated final euro amount must agree with the tax breakdown and card payment", () => {
  for (const cells of [[box("15.83 0.87 16.70", 440, 420, 470)],
    [box("15.83 0.87", 440, 420), box("16,70", 440, 740)]]) {
    const native = page(box("TOTAL", 440, 80), ...cells, box("CARTE BLEUE", 540, 80),
      box("16.70", 540, 750), box("TOTAL (Euro)", 650, 80), box("16,70", 650, 750));
    const hint = readAndroidReceiptTotal(native, "preview");
    assert.equal(hint?.minor, 1670);
    assert.equal(hint?.currency, "EUR");
    assert.equal(hint?.label, native.lines.at(-2));
    assert.equal(readAndroidReceiptTotal(native), undefined);
    assert.equal(readAndroidPaymentEvidence(native, "preview")?.length, 2);
    for (const [index, text] of [[1, "15.84 0.87 16.70"], [1, "15.83 0.87 16.71"],
      [native.lines.length - 3, "16.71"], [native.lines.length - 1, "16.71"]] as const) {
      const changed = structuredClone(native);
      changed.lines[index]!.text = text;
      assert.equal(readAndroidReceiptTotal(changed, "preview"), undefined);
    }
  }
});

test("only a clipped, positioned transaction reference can be skipped for a payment hint", () => {
  const ref = "01/02/26 12:34 Ref /Seq # 123456";
  const footer = {
    ...box(ref, 920, 60), bounds: null,
    elements: ref.split(" ").map((word, i) => ({
      ...box(word, 920, 60 + i * 130), bounds: i === 5 ? null : box(word, 920, 60 + i * 130).bounds,
    })),
  };
  const native = page(box("AMOUNT DUE", 410, 80), box("17.16", 410, 750),
    box("TOTALL", 510, 80), box("17.16", 510, 750),
    box("Credi t/Debi t", 620, 80), box("$ 17.16", 620, 750), footer);
  const original = structuredClone(native);
  assert.equal(readAndroidReceiptTotal(native, "preview")?.minor, 1716);
  assert.equal(readAndroidPaymentEvidence(native, "preview")?.length, 2);
  assert.equal(readAndroidReceiptTotal(native), undefined);
  assert.equal(readAndroidPaymentEvidence(native), undefined);
  assert.equal(reconstructAndroidPriceColumn(native, 20), undefined);
  assert.deepEqual(native, original);
  for (const index of [0, 1, 2, 3, 4, 5]) {
    const changed = structuredClone(native);
    changed.lines[index]!.bounds = null;
    assert.equal(readAndroidReceiptTotal(changed, "preview"), undefined);
  }
  for (const text of ["Milk", "TOTAL", "17.16", ref + " 1.00"]) {
    const changed = structuredClone(native);
    changed.lines[6]!.text = text;
    changed.lines[6]!.elements = [];
    assert.equal(readAndroidReceiptTotal(changed, "preview"), undefined);
  }
  footer.elements[0]!.bounds = box("01/02/26", 510, 80).bounds;
  assert.equal(readAndroidPaymentEvidence(native, "preview"), undefined);
});
