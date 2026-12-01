import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildReceiptDraftFromVisionResult } from "../receiptOcr.js";

const here = dirname(fileURLToPath(import.meta.url));

function visionFixture(name: string) {
  const observations = readFileSync(resolve(here, "..", "test-fixtures", name), "utf8")
    .trim()
    .split("\n")
    .map((row) => {
      const [x, y, width, height, confidence, ...text] = row.split("\t");
      if (!x || !y || !width || !height || !confidence || text.length === 0) {
        throw new Error(`Invalid Vision fixture row: ${row}`);
      }
      return {
        x: Number(x),
        y: Number(y),
        width: Number(width),
        height: Number(height),
        confidence: Number(confidence),
        alternatives: [],
        text: text.join("\t"),
      };
    });
  return { observations };
}

function lineByText(draft: ReturnType<typeof buildReceiptDraftFromVisionResult>, rawText: string) {
  const line = draft.lines.find((candidate) => candidate.rawText === rawText);
  assert.ok(line, `Missing OCR line ${rawText}`);
  return line;
}

test("real E-Center Vision fixture reconciles and keeps the inferred amount reviewable", () => {
  const draft = buildReceiptDraftFromVisionResult(visionFixture("vision-edeka.tsv"), "draft:edeka-vision");

  assert.equal(draft.storeName, "E-CENTER PLÄRRER");
  assert.equal(draft.printedTotal!.minor, 2015);
  assert.equal(draft.lines.length, 11);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 2015);

  assert.deepEqual(lineByText(draft, "MANGOS").explicitCount, 4);
  assert.deepEqual(lineByText(draft, "TANTE F.PLUND: 2").explicitCount, 2);
  assert.deepEqual(lineByText(draft, "COCA-COLA 6X1,25L/").packageQuantity, { value: 7.5, unit: "l" });
  assert.equal(lineByText(draft, "App Preis / Rabatt").role, "discount");

  const apples = lineByText(draft, "AEPFEL");
  assert.equal(apples.paidAmount.minor, 100);
  assert.equal(apples.confidence, 0.3);
  assert.deepEqual(apples.priceBasis, { kind: "line", paid: { minor: 100, currency: "EUR" } });
  assert.deepEqual(apples.sourceRegion, {
    page: 0,
    x: 0.2242,
    y: 0.5581,
    width: 0.0902,
    height: 0.016,
  });
});

test("incomplete single charge is inferred from a readable printed total and stays reviewable", () => {
  const draft = buildReceiptDraftFromVisionResult(
    visionFixture("vision-incomplete-single-line.tsv"),
    "draft:incomplete-single-line",
  );

  assert.equal(draft.storeName, "E-CENTER PLÄRRER");
  assert.equal(draft.printedTotal!.minor, 500);
  assert.equal(draft.lines.length, 2);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 500);

  const milk = lineByText(draft, "MILCH");
  assert.equal(milk.paidAmount.minor, 200);
  assert.equal(milk.confidence, 0.95);

  const bread = lineByText(draft, "BROT");
  assert.equal(bread.paidAmount.minor, 300);
  assert.equal(bread.confidence, 0.3);
  assert.deepEqual(bread.priceBasis, { kind: "line", paid: { minor: 300, currency: "EUR" } });
});

test("camera-framed incomplete receipt tolerates translated columns and perspective skew", () => {
  const draft = buildReceiptDraftFromVisionResult({
    observations: [
      { text: "E-CENTER PLÄRRER", alternatives: [], confidence: 1, x: 0.682, y: 0.8203, width: 0.2, height: 0.04 },
      { text: "EUR", alternatives: [], confidence: 1, x: 0.6525, y: 0.8089, width: 0.0585, height: 0.0317 },
      { text: "MILCH", alternatives: [], confidence: 1, x: 0.6208, y: 0.7357, width: 0.0813, height: 0.0388 },
      { text: "2,00", alternatives: [], confidence: 1, x: 0.8597, y: 0.6817, width: 0.0582, height: 0.028 },
      { text: "BROT", alternatives: [], confidence: 1, x: 0.5917, y: 0.678, width: 0.0695, height: 0.0329 },
      { text: ",00", alternatives: [], confidence: 1, x: 0.8275, y: 0.625, width: 0.0407, height: 0.0174 },
      { text: "SUMME", alternatives: [], confidence: 1, x: 0.5404, y: 0.5643, width: 0.0952, height: 0.0405 },
      { text: "5,00", alternatives: [], confidence: 1, x: 0.7583, y: 0.5188, width: 0.0588, height: 0.0268 },
    ],
  }, "draft:camera-framed-incomplete");

  assert.equal(draft.printedTotal!.minor, 500);
  assert.equal(draft.lines.length, 2);
  assert.equal(lineByText(draft, "MILCH").paidAmount.minor, 200);
  assert.equal(lineByText(draft, "BROT").paidAmount.minor, 300);
  assert.equal(lineByText(draft, "BROT").confidence, 0.3);
});

test("readable item charges remain reviewable when the printed total amount is missing", () => {
  const draft = buildReceiptDraftFromVisionResult(
    visionFixture("vision-missing-total.tsv"),
    "draft:missing-total",
  );

  assert.equal(draft.storeName, "E-CENTER PLÄRRER");
  assert.equal(draft.printedTotal, null);
  assert.equal(draft.lines.length, 2);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 500);
  assert.equal(lineByText(draft, "MILCH").paidAmount.minor, 200);
  assert.equal(lineByText(draft, "BROT").paidAmount.minor, 300);
});

test("real Kaufland Vision fixture preserves totals, money-only lines, and multipliers", () => {
  const draft = buildReceiptDraftFromVisionResult(visionFixture("vision-kaufland.tsv"), "draft:kaufland-vision");

  assert.equal(draft.storeName, "Kaufland");
  assert.equal(draft.printedTotal!.minor, 5666);
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 5666);

  assert.equal(lineByText(draft, "Gönrgy Disco Cr.Ze").explicitCount, 2);
  assert.equal(lineByText(draft, "Star Seattle Garam").explicitCount, 2);
  assert.equal(lineByText(draft, "KGold Grana Padano").explicitCount, 2);
  assert.equal(lineByText(draft, "Granataepfel St.").explicitCount, 3);
  assert.deepEqual(lineByText(draft, "Romatomaten 500g").packageQuantity, { value: 500, unit: "g" });

  const discount = lineByText(draft, "K Card XTRA Rabatt");
  assert.equal(discount.role, "discount");
  assert.equal(discount.paidAmount.minor, -40);

  const bag = lineByText(draft, "Papiertasche");
  assert.equal(bag.role, "bag");
  assert.equal(bag.paidAmount.minor, 50);

  const deposits = draft.lines.filter((line) => line.role === "deposit");
  assert.ok(deposits.length >= 1);
  assert.ok(deposits.every((line) => line.rawText === "Pfandartikel"));
});

test("Kaufland cash tender and change recover an unreadable printed total", () => {
  const draft = buildReceiptDraftFromVisionResult(
    visionFixture("vision-kaufland-cash-tender.tsv"),
    "draft:kaufland-cash-tender",
  );

  assert.equal(draft.storeName, "Kaufland");
  assert.equal(draft.printedTotal!.minor, 6175);
  assert.equal(draft.lines.length, 21);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 6175);
});

test("picker-reencoded Kaufland total stays reviewable when the cents fragment is corrupt", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const corruptTotal = fixture.observations.map((observation) => (
    observation.text === ",6.,6"
      ? {
          ...observation,
          text: "1, 5.6",
          x: 0.603093,
          y: 0.136628,
          width: 0.072165,
          height: 0.036372,
          confidence: 0.3,
        }
      : observation
  ));

  const draft = buildReceiptDraftFromVisionResult(
    { observations: corruptTotal },
    "draft:kaufland-picker-reencoded",
  );

  assert.equal(draft.printedTotal, null);
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 5666);
});

test("low-confidence Kaufland total-label OCR miss keeps readable lines reviewable", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const misreadTotalLabel = fixture.observations.map((observation) => (
    observation.text === "Summe"
      ? {
          ...observation,
          text: "Sune",
          confidence: 0.5,
          alternatives: ["Sune", "Sunire", "Sume"],
        }
      : observation
  ));

  const draft = buildReceiptDraftFromVisionResult(
    { observations: misreadTotalLabel },
    "draft:kaufland-total-label-miss",
  );

  assert.equal(draft.printedTotal, null);
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 5666);
});
