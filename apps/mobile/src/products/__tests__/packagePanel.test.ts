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

// Reduced layouts from the Mi A3 run. Recognition can return column-major
// boxes, including separate kJ and kcal lines beneath one energy label.
function columns(...boxes: [string, number, number, number][]) {
  const image = panel(...boxes.map(([text]) => text));
  image.imageWidth = 400;
  for (const [i, [, left, top, right]] of boxes.entries()) {
    image.lines[i]!.bounds = { left, right, top, bottom: top + 24 };
  }
  return image;
}

test("single-column geometry joins same-row values and leaves a blank fat row blank", () => {
  const result = readPackagePanel(columns(
    ["Typical values per 100g", 50, 20, 350], ["Energy", 20, 60, 110], ["Fat", 20, 125, 60],
    ["Carbohydrate", 20, 155, 190], ["Protein", 20, 185, 90],
    ["1139 kJ", 270, 61, 350], ["268 kcal", 270, 90, 350], ["67g", 270, 156, 320], ["Og", 270, 186, 300],
  ));
  assert.deepEqual(result?.rows.map(r => [r.key, r.value]), [["energy-kcal_100g", 268], ["carbohydrates_100g", 67]]);
});

test("German stacked reference keeps less-than values unresolved", () => {
  const result = readPackagePanel(columns(
    ["Je", 312, 10, 350], ["Nährwerte", 20, 40, 160], ["100 g", 275, 40, 350],
    ["Fett", 20, 85, 100], ["<0,5g", 280, 85, 350],
    ["Kohlenhydrate", 20, 120, 185], ["69 g", 280, 120, 350],
  ));
  assert.equal(result?.heading, "Je 100 g");
  assert.deepEqual(result?.rows.map(r => r.value), [69]);
  assert.ok(result && result.crop.originY <= 10);
});

test("misaligned amounts, duplicate columns, inequalities and competing reference amounts stay unresolved", () => {
  const header: [string, number, number, number] = ["Per 100g", 210, 10, 300];
  const name: typeof header = ["Fat", 20, 60, 80];
  const value: typeof header = ["5 g", 230, 60, 275];
  for (const extra of [["2 g", 325, 60, 370], ["<", 210, 60, 225], ["Salt", 90, 60, 140],
    ["per pack", 310, 10, 390], ["10 g", 330, 110, 390]] as (typeof header)[]) {
    assert.equal(readPackagePanel(columns(header, name, value, extra)), undefined, extra[0]);
  }
  assert.equal(readPackagePanel(columns(header, name, ["5 g", 230, 88, 275])), undefined);
  assert.equal(readPackagePanel(columns(header, name, ["5 g", 340, 60, 380])), undefined);
  assert.equal(readPackagePanel(columns(header, name, ["<5 g", 230, 60, 275])), undefined);
});

test("energy needs an explicit kcal reading in the same column, never a converted kJ value", () => {
  const base: [string, number, number, number][] = [
    ["Per 100g", 220, 10, 300], ["Energy", 20, 60, 110], ["1139 kJ", 230, 60, 295],
  ];
  assert.equal(readPackagePanel(columns(...base)), undefined);
  assert.equal(readPackagePanel(columns(...base, ["268 kcal", 315, 90, 390])), undefined);
  assert.equal(readPackagePanel(columns(...base, ["268 kcal", 220, 160, 300])), undefined);
  assert.equal(readPackagePanel(columns(...base, ["Fat", 20, 90, 75], ["268 kcal", 220, 90, 300])), undefined);
  assert.equal(readPackagePanel(columns(...base, ["250 g", 330, 10, 395], ["268 kcal", 220, 90, 300])), undefined);
});

test("split rows do not turn weak evidence or a lookalike letter into a number", () => {
  const image = columns(["Per 100g", 210, 10, 300], ["Fat", 20, 60, 80], ["0 g", 230, 60, 275],
    ["Protein", 20, 96, 130], ["Og", 230, 96, 275]);
  image.lines[2]!.confidence = 0.1;
  assert.equal(readPackagePanel(image), undefined);
  image.lines[2]!.confidence = 0.92;
  assert.deepEqual(readPackagePanel(image)?.rows.map(row => row.value), [0]);
});

test("the explicitly headed 100 g column stays separate from serving amounts and percentages", () => {
  const panel = columns(
    ["Per 100g", 142, 20, 200], ["Per serving", 261, 20, 357],
    ["Fat", 12, 72, 60], ["4.3g", 154, 72, 198], ["0.9g", 307, 74, 354], ["1%", 365, 72, 395],
    ["Carbohydrate", 12, 111, 130], ["7 g", 303, 111, 355],
    ["Protein", 12, 148, 80], ["19.4 g", 148, 148, 199], ["3.9g", 310, 148, 355],
  );
  const result = readPackagePanel(panel);
  assert.deepEqual(result?.rows.map(r => [r.key, r.value]), [["fat_100g", 4.3], ["proteins_100g", 19.4]]);
  assert.equal(result?.heading, "Per 100g");
  assert.ok(result?.rows.every(r => !r.text.includes("0.9g")));
});

test("no serving fallback for missing, qualified, displaced, doubled or low-confidence cells", () => {
  const header: [string, number, number, number][] = [["Per 100g", 140, 20, 200], ["Per 30g", 260, 20, 350]];
  const label: typeof header[number] = ["Fat", 10, 70, 65];
  const cell: typeof label = ["5g", 170, 70, 199];
  const serving: typeof label = ["1.5g", 310, 70, 350];
  for (const extra of [
    [], ["<0.5g", 161, 70, 202], ["0.5g", 215, 70, 252], ["05g", 167, 70, 199],
  ] as ([] | typeof label)[]) {
    assert.equal(readPackagePanel(columns(...header, label, ...(extra.length ? [extra] : []), serving)), undefined);
  }
  for (const extra of [["<", 150, 70, 164], ["5g", 125, 70, 150], ["Protein", 70, 70, 125],
    ["per 80g", 210, 20, 255], ["as prepared", 20, 110, 110]] as typeof header) {
    assert.equal(readPackagePanel(columns(...header, label, cell, serving, extra)), undefined);
  }
  const poor = columns(...header, label, cell, serving);
  poor.lines[3]!.confidence = 0.1;
  assert.equal(readPackagePanel(poor), undefined);
  assert.equal(readPackagePanel(columns(...header, label, cell)), undefined);
});

test("two nutrient names cannot share a pair of amount boxes or a displaced qualifier", () => {
  const panel = columns(
    ["Per 100g", 140, 20, 200], ["Per 30g", 260, 20, 350],
    ["Fat", 10, 70, 65], ["Protein", 10, 90, 90],
    ["5g", 170, 80, 199], ["1.5g", 310, 80, 350],
  );
  assert.equal(readPackagePanel(panel), undefined);
  panel.lines[3]!.text = "<";
  assert.equal(readPackagePanel(panel), undefined);
});

test("a slightly taller value box can overlap the header margin without entering its row", () => {
  const panel = columns(
    ["Per 100g", 230, 20, 320], ["Energy", 20, 47, 105], ["463kJ/110kcal", 176, 43, 320],
    ["Protein", 20, 84, 105], ["10.7g", 241, 92, 320],
  );
  panel.lines[2]!.bounds!.bottom = 76;
  panel.lines[4]!.bounds!.bottom = 123;
  assert.deepEqual(readPackagePanel(panel)?.rows.map(row => row.value), [110, 10.7]);
});

test("a detached less-than symbol remains a qualifier even when its box is too small to align", () => {
  const panel = columns(
    ["Per 100g", 140, 20, 200], ["Per 30g", 260, 20, 350],
    ["Fat", 10, 70, 65], ["0.5g", 160, 70, 199], ["0.1g", 310, 70, 350], ["<", 149, 78, 159],
  );
  panel.lines[5]!.bounds!.bottom = 84;
  assert.equal(readPackagePanel(panel), undefined);
});
