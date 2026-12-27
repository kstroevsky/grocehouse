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
        alternatives: [] as string[],
        totalRecovery: false,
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

test("Vision adapter validates provider observations against the shared OCR contract", () => {
  assert.throws(() => buildReceiptDraftFromVisionResult({ observations: [] }, "draft:invalid-vision-result"));
});

test("Vision adapter rejects bounding boxes that extend beyond the tolerated image edge", () => {
  assert.throws(
    () => buildReceiptDraftFromVisionResult({
      observations: [{
        text: "Invalid bounds",
        confidence: 1,
        alternatives: [],
        totalRecovery: false,
        x: 0.1,
        y: -0.02,
        width: 0.2,
        height: 0.03,
      }],
    }, "draft:invalid-vision-bounds"),
    (error: unknown) => error instanceof Error && error.name === "ZodError",
  );
});

const kauflandRoiTotal = {
  text: "56,66",
  confidence: 1,
  alternatives: ["56,66"],
  totalRecovery: true,
  x: 0.6212701612234783,
  y: 0.1381380816680907,
  width: 0.05230067994360903,
  height: 0.013867957827071066,
};

const kauflandSeptemberRoiTotal = {
  text: "61,75",
  confidence: 1,
  alternatives: ["61,75"],
  totalRecovery: true,
  x: 0.611047018724711,
  y: 0.32359136075635186,
  width: 0.12436086724248935,
  height: 0.03287205353917234,
};

function dateObservation(text: string, x = 0.3) {
  return {
    text,
    confidence: 1,
    alternatives: [] as string[],
    x,
    y: 0.035,
    width: 0.16,
    height: 0.012,
  };
}

test("receipt-printed German purchase time wins over image capture time", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const draft = buildReceiptDraftFromVisionResult({
    capturedAt: "2026:12:10 20:00:00",
    observations: [...fixture.observations, dateObservation("Datum 27.11.2026 18:45")],
  }, "draft:printed-purchase-date");

  assert.equal(draft.purchasedAt, "2026-11-27T17:45:00.000Z");
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.printedTotal?.minor, 5666);
});

test("receipt date and time split across one OCR row use Berlin summer offset", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const draft = buildReceiptDraftFromVisionResult({
    observations: [
      ...fixture.observations,
      dateObservation("10.07.2026"),
      dateObservation("18:45", 0.48),
    ],
  }, "draft:split-printed-date");

  assert.equal(draft.purchasedAt, "2026-07-10T16:45:00.000Z");
});

test("ISO-style printed purchase timestamp is interpreted as German local time", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const draft = buildReceiptDraftFromVisionResult({
    observations: [...fixture.observations, dateObservation("Datum 2026-11-27 18:45:12")],
  }, "draft:iso-style-printed-date");

  assert.equal(draft.purchasedAt, "2026-11-27T17:45:12.000Z");
});

test("undated OCR fixtures preserve the capture-metadata fallback", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const draft = buildReceiptDraftFromVisionResult({
    capturedAt: "2026:11:27 18:45:00",
    observations: fixture.observations,
  }, "draft:no-printed-date");

  assert.equal(draft.purchasedAt, "2026-11-27T17:45:00.000Z");
});

test("coupon expiry is excluded from purchase-date extraction", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const draft = buildReceiptDraftFromVisionResult({
    capturedAt: "2026:12:10 20:00:00",
    observations: [
      ...fixture.observations,
      dateObservation("Gültig bis 30.12.2026 19:45"),
      { ...dateObservation("Kaufdatum 27.11.26 18:45"), y: 0.012 },
    ],
  }, "draft:exclude-expiry");

  assert.equal(draft.purchasedAt, "2026-11-27T17:45:00.000Z");
});

test("invalid, conflicting and DST-ambiguous printed dates require manual review", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  for (const dates of [
    ["31.02.2026 18:45"],
    ["29.03.2026 02:30"],
    ["25.10.2026 02:30"],
    ["27.11.2026 18:45", "28.11.2026 18:45"],
  ]) {
    assert.throws(() => buildReceiptDraftFromVisionResult({
      capturedAt: "2026:12:10 20:00:00",
      observations: [
        ...fixture.observations,
        ...dates.map((date, index) => ({ ...dateObservation(date), y: 0.035 - index * 0.022 })),
      ],
    }, "draft:invalid-printed-date"), /OCR purchase date is invalid or conflicting/);
  }
});

test("real E-Center OCR requires manual recovery when AEPFEL has only a cents fragment", () => {
  const fixture = visionFixture("vision-edeka.tsv");
  assert.ok(fixture.observations.some((observation) => observation.text === "AEPFEL"));
  assert.ok(fixture.observations.some((observation) => observation.text === ",00"));
  assert.throws(
    () => buildReceiptDraftFromVisionResult(fixture, "draft:edeka-vision"),
    /OCR could not determine the amount for AEPFEL/,
  );
});

test("missing item charge is not inferred from a readable printed total", () => {
  assert.throws(
    () => buildReceiptDraftFromVisionResult(
      visionFixture("vision-incomplete-single-line.tsv"),
      "draft:incomplete-single-line",
    ),
    /OCR could not determine the amount for BROT/,
  );
});

test("camera-framed incomplete receipt cannot invent the missing price", () => {
  assert.throws(() => buildReceiptDraftFromVisionResult({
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
  }, "draft:camera-framed-incomplete"), /OCR could not determine the amount for BROT/);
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
  assert.equal(lineByText(draft, "Mungobohnen 200g").paidAmount.minor, 199);

  for (const label of [
    "Gönrgy Disco Cr.Ze",
    "Gönrgy Lucky Ch.Ze",
    "Gönrgy Blueberry",
    "KGold.getr.Tomaten",
    "Oetk .Mousse",
  ]) {
    assert.equal(lineByText(draft, label).confidence, 0.5);
  }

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

test("September Kaufland ROI recovery overrides fragmented and cash-tender OCR", () => {
  const fixture = visionFixture("vision-kaufland-cash-tender.tsv");
  const sumLabel = fixture.observations.find((observation) => observation.text === "Summe");
  assert.equal(sumLabel?.confidence, 0.5);

  const draft = buildReceiptDraftFromVisionResult(
    { observations: [...fixture.observations, kauflandSeptemberRoiTotal] },
    "draft:kaufland-september-roi-total",
  );

  assert.equal(draft.printedTotal!.minor, 6175);
  assert.equal(draft.lines.length, 21);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 6175);
  assert.equal(draft.lines.some((line) => line.rawText === kauflandSeptemberRoiTotal.text), false);
});

test("real September Kaufland OCR preserves extended charges on multiplier rows", () => {
  const fixture = visionFixture("vision-kaufland-september-20260929.tsv");
  const draft = buildReceiptDraftFromVisionResult(
    { observations: [...fixture.observations, kauflandSeptemberRoiTotal] },
    "draft:kaufland-september-real-multiplier-rows",
  );

  assert.equal(draft.storeName, "Kaufland");
  assert.equal(draft.printedTotal!.minor, 6175);
  assert.equal(draft.lines.length, 21);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 6175);
  assert.deepEqual(
    draft.lines.filter((line) => line.rawText === "Müllermilch").map((line) => line.paidAmount.minor),
    [149, 358],
  );
  assert.deepEqual(
    draft.lines.filter((line) => line.rawText === "Pfandartikel").map((line) => line.paidAmount.minor),
    [25, 25, 50, 100],
  );
  assert.equal(lineByText(draft, "Kiwi gelb St.").paidAmount.minor, 395);
  assert.equal(lineByText(draft, "Papiertasche").paidAmount.minor, 50);
  assert.equal(draft.lines.some((line) => line.rawText === kauflandSeptemberRoiTotal.text), false);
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

test("Kaufland ROI total takes precedence over malformed full-page OCR and nearby tax amounts", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const observations = fixture.observations.filter((observation) => observation.text !== "56");
  observations.push(kauflandRoiTotal);

  const draft = buildReceiptDraftFromVisionResult({ observations }, "draft:kaufland-roi-total");

  assert.equal(draft.storeName, "Kaufland");
  assert.equal(draft.printedTotal!.minor, 5666);
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 5666);
  assert.equal(draft.lines.some((line) => line.rawText === kauflandRoiTotal.text), false);
});

test("incorrect full-page total candidate does not override a readable ROI amount", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const observations = fixture.observations
    .filter((observation) => observation.text !== "56")
    .map((observation) => (
      observation.text === ",6.,6"
        ? { ...observation, text: "1, 5.6" }
        : observation
    ));
  observations.push(kauflandRoiTotal);

  const draft = buildReceiptDraftFromVisionResult({ observations }, "draft:kaufland-roi-overrides-misread");

  assert.equal(draft.printedTotal!.minor, 5666);
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 5666);
});

test("ROI total takes precedence over a wrong full-page amount on the same row", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const observations = fixture.observations.filter((observation) => (
    observation.text !== "56" && observation.text !== ",6.,6"
  ));
  observations.push(
    { ...kauflandRoiTotal, text: "15,66", totalRecovery: false },
    kauflandRoiTotal,
  );

  const draft = buildReceiptDraftFromVisionResult({ observations }, "draft:kaufland-roi-same-row");

  assert.equal(draft.printedTotal!.minor, 5666);
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 5666);
});

test("duplicate ROI total observations do not duplicate receipt lines", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const observations = fixture.observations.filter((observation) => observation.text !== "56");
  observations.push(kauflandRoiTotal, { ...kauflandRoiTotal });

  const draft = buildReceiptDraftFromVisionResult({ observations }, "draft:kaufland-duplicate-roi-total");

  assert.equal(draft.printedTotal!.minor, 5666);
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 5666);
});

test("recovered printed total rejects an inconsistent receipt line sum", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const observations = fixture.observations.filter((observation) => observation.text !== "56");
  observations.push({ ...kauflandRoiTotal, text: "56,67" });

  assert.throws(
    () => buildReceiptDraftFromVisionResult({ observations }, "draft:kaufland-roi-total-mismatch"),
    /OCR lines total 5666 cents but printed total is 5667 cents/,
  );
});

test("ROI recovery observations do not shift receipt line column grouping", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const roiTotal = {
    ...kauflandRoiTotal,
    x: 0.46,
    y: 0.127,
    width: 0.08,
    height: 0.014,
  };

  const draft = buildReceiptDraftFromVisionResult(
    { observations: [...fixture.observations, roiTotal] },
    "draft:kaufland-roi-line-isolation",
  );

  assert.equal(draft.printedTotal!.minor, 5666);
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 5666);
});

test("nearby VAT amounts do not become the printed total when the total OCR is missing", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const observations = fixture.observations.filter((observation) => (
    observation.text !== "56" && observation.text !== ",6.,6"
  ));

  const draft = buildReceiptDraftFromVisionResult({ observations }, "draft:kaufland-vat-is-not-total");

  assert.equal(draft.printedTotal, null);
  assert.equal(draft.lines.length, 37);
  assert.equal(draft.lines.reduce((sum, line) => sum + line.paidAmount.minor, 0), 5666);
});

test("missing Summe label remains a controlled extraction failure", () => {
  const fixture = visionFixture("vision-kaufland.tsv");
  const observations = fixture.observations.filter((observation) => observation.text !== "Summe");

  assert.throws(
    () => buildReceiptDraftFromVisionResult({ observations }, "draft:kaufland-missing-total-label"),
    /OCR could not locate the receipt total label/,
  );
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

// Freeze monetary and quantity pairing against independently annotated receipts.
// Known Vision text substitutions are explicitly accounted for, so improvements
// to the OCR source do not create a false regression.
test("development Vision corpus keeps prices, roles and quantities on their annotated rows", () => {
  const manifest = JSON.parse(readFileSync(resolve(here, "../../../../../packages/testing/fixtures/p2-corpus.manifest.json"), "utf8")) as {
    receipts: Array<{ extractionGroundTruth: { printedTotalMinor: number; lines: Array<{
      rawText: string; role: string; paidAmountMinor: number;
      explicitCount?: number; acquisitionQuantity?: unknown; packageQuantity?: unknown;
    }> } }>;
  };
  for (const [fixtureName, receiptIndex, allowedTextDifferences] of [
    ["vision-kaufland.tsv", 0, [11, 25, 26, 30]],
    ["vision-kaufland-september-20260929.tsv", 2, [3, 11, 17]],
  ] as const) {
    const truth = manifest.receipts[receiptIndex]!.extractionGroundTruth;
    const draft = buildReceiptDraftFromVisionResult(visionFixture(fixtureName), `draft:corpus-${receiptIndex}`);
    assert.equal(draft.lines.length, truth.lines.length, fixtureName);
    for (const [index, expected] of truth.lines.entries()) {
      const actual = draft.lines[index]!;
      assert.equal(actual.role, expected.role, `${fixtureName} line ${index + 1} role`);
      assert.equal(actual.paidAmount.minor, expected.paidAmountMinor, `${fixtureName} line ${index + 1} amount`);
      assert.deepEqual(actual.acquisitionQuantity, expected.acquisitionQuantity, `${fixtureName} line ${index + 1} acquired quantity`);
      assert.deepEqual(actual.packageQuantity, expected.packageQuantity, `${fixtureName} line ${index + 1} package quantity`);
      assert.equal(actual.explicitCount, expected.explicitCount, `${fixtureName} line ${index + 1} count`);
      if (actual.rawText !== expected.rawText) {
        assert.ok((allowedTextDifferences as readonly number[]).includes(index + 1), `${fixtureName} line ${index + 1} new text discrepancy`);
      }
    }
    if (receiptIndex === 0) assert.equal(draft.printedTotal?.minor, truth.printedTotalMinor);
    else assert.equal(draft.printedTotal, null, "September total remains unreadable without its separate ROI capture");
  }
});
