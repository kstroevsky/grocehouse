import assert from "node:assert/strict";
import test from "node:test";
import { readKilogramRows } from "../androidKilograms.js";

function box(text: string, top: number, left: number) {
  const elements = text.split(" ").map((word, i) => ({
    id: "token-" + i, text: word, confidence: 1,
    bounds: { left: left + 40 * i, right: left + 34 + 40 * i, top, bottom: top + 36 },
  }));
  return { id: top + "-" + left, text, elements, confidence: 1,
    bounds: { left, top, right: elements.at(-1)!.bounds.right, bottom: top + 36 } };
}

test("kilogram rates retain the printed currency and round once in integer grams", () => {
  for (const [formula, charge, expected] of [
    ["4.418 kg x 1,49 EUR/Kg", "6,58 B", [4418, 149, 658, "EUR"]],
    ["0,206 kgx 4, 90 €/kg", "1,01 A", [206, 490, 101, "EUR"]],
    ["0, 878 kg × 1,00 EUR/kg", "0,88", [878, 100, 88, "EUR"]],
    ["0,914 kg x 28,00 DKK/kg", "25,59 B", [914, 2800, 2559, "DKK"]],
  ] as const) {
    const rows = readKilogramRows([box(formula, 220, 100), box(charge, 180, 700)]);
    assert.deepEqual(rows.map(r => [r.grams, r.rateMinor, r.paidMinor, r.currency]), [expected]);
  }
});

test("a detached currency must be unique, close and on the same baseline", () => {
  const lines = [box("0,080 kg X 79,90", 220, 100), box("6,39 B", 180, 700)];
  const unit = box("SEK/kg", 220, 280);
  assert.equal(readKilogramRows([...lines, unit])[0]?.currency, "SEK");
  for (const extra of [[], [unit, box("EUR/kg", 220, 290)], [box("EUR/kg", 240, 280)],
    [box("EUR/kg", 220, 430)], [box("ELR/kg", 220, 280)]]) {
    assert.deepEqual(readKilogramRows([...lines, ...extra]), []);
  }
});

test("unassigned prices, decimal ties, package hints and conflicting tokens cannot establish weight", () => {
  const price = box("1,01 A", 180, 700);
  const formula = box("0,206 kg x 4,90 EUR/kg", 220, 100);
  for (const lines of [
    [formula], [formula, price, box("2,00", 180, 600)], [formula, price, box(formula.text, 223, 100)],
    [formula, box("1,00 A", 180, 700)], [formula, box("1,01 A", 100, 700)],
    [formula, box("1,01 8", 180, 700)], [box("0,500 kg x 2,01 EUR/kg", 220, 100), price],
    [box("1kg", 220, 100), price], [box("1,000 x 1,01", 220, 100), price],
    [box("0,206 kg x 4,90 EUR/100g", 220, 100), price],
    [box("2.515 kg X 24.50", 220, 100), box("161.62", 180, 700)],
  ]) assert.deepEqual(readKilogramRows(lines), []);
  formula.elements[0]!.text = "0,207";
  assert.deepEqual(readKilogramRows([formula, price]), []);
});
