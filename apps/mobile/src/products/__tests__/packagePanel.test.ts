import assert from "node:assert/strict";
import test from "node:test";
import type { NativeReceiptOcrResult } from "../../../modules/receipt-ocr";
import { readPackagePanel } from "../packagePanel";

function panel(...rows: string[]): NativeReceiptOcrResult {
  return {
    engine: "mlkit-latin-bundled", imageWidth: 720, imageHeight: 1280, rotationDegrees: 0,
    coordinateSystem: "mlkit-image-pixels",
    lines: rows.map((text, i) => ({
      text, id: String(i), confidence: 0.94, elements: [], corners: null,
      bounds: { left: 80, right: 620, top: 100 + i * 60, bottom: 140 + i * 60 },
    })),
  };
}

test("package rows keep their own wording, decimal comma and explicit zero", () => {
  const result = readPackagePanel(panel("Nährwerte je 100 g", "Brennwert 800 kJ / 191 kcal", "Fett 0 g",
    "davon gesättigte Fettsäuren 0 g", "Kohlenhydrate 31,2 g", "davon Zucker 1 g", "Eiweiß 5,4 g"));
  assert.equal(result?.heading, "Nährwerte je 100 g");
  assert.deepEqual(result?.rows.map(r => [r.key, r.value]), [
    ["energy-kcal_100g", 191], ["fat_100g", 0], ["carbohydrates_100g", 31.2], ["proteins_100g", 5.4],
  ]);
  assert.equal(result?.rows[3]?.text, "Eiweiß 5,4 g");
  assert.ok(result && result.crop.originY <= 100 && result.crop.originY + result.crop.height >= 500);
});

test("serving or volume columns, competing headings and ambiguous rows cannot become per-100-g edits", () => {
  for (const lines of [
    ["Nutrition per 100 ml", "Fat 4 g"], ["Fat 2 g"], ["per 100 g", "Fett 5 g", "Portion 30 g"],
    ["per 100 g", "100 g", "Protein 3 g"], ["per 100 g", "Fat 1 g 2 g"],
    ["per 100 g", "Fat 2 g", "Fett 3 g"], ["per 100 g", "Fat 1,000 g"], ["per 100 g", "Protein <0.1 g"],
    ["per 100 g", "Protein 5 g", "2 g"], ["per 100 g", "Protein", "6 g"], ["per 100 g", "Energy 360 kJ"],
    ["per 100 g", "Fett 101 g"], ["per 100 g", "Salt 5 g"], ["per 100 g", "Fat 4 g", "prepared with milk"],
  ]) assert.equal(readPackagePanel(panel(...lines)), undefined, lines.join(" / "));
  const side = panel("per 100 g", "Fat 4 g", "Protein 3 g");
  side.lines[2]!.bounds = { left: 630, right: 700, top: 160, bottom: 200 };
  assert.equal(readPackagePanel(side), undefined);
});

test("an unreadable nutrient stays missing even when its neighbour is legible", () => {
  const image = panel("per 100 g", "Protein 5 g", "Fat 4 g", "Carbohydrate");
  image.lines[2]!.confidence = 0.1;
  assert.deepEqual(readPackagePanel(image)?.rows.map(row => row.key), ["proteins_100g"]);
  image.lines[0]!.confidence = 0.1;
  assert.equal(readPackagePanel(image), undefined);
});
