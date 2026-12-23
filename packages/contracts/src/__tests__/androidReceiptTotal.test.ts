import assert from "node:assert/strict";
import test from "node:test";
import { readAndroidReceiptTotal, requiresTotalLayout } from "../androidReceiptTotal.js";
import { reconstructAndroidPriceColumn } from "../androidPriceColumn.js";
import type { NativeReceiptOcrResult } from "../receiptOcr.js";

function box(text: string, top: number, left: number, width = 120) {
  return { id: top + "-" + left, text, elements: [], confidence: 1,
    bounds: { left, top, right: left + width, bottom: top + 36 } };
}

function page(...lines: ReturnType<typeof box>[]): NativeReceiptOcrResult {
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
