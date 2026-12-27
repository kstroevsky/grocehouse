import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReceiptDraftFromOcrResult,
  previewReceiptPriceColumn,
  RECEIPT_OCR_PARSER_VERSION,
  type NormalizedReceiptOcrObservation,
} from "../receiptOcr.js";
import { receiptLineApprovalState } from "../receiptIntegrity.js";

function receiptObservations(withConfidence: boolean): NormalizedReceiptOcrObservation[] {
  const observation = (
    text: string,
    x: number,
    y: number,
    page = 0,
  ): NormalizedReceiptOcrObservation => ({
    text,
    x,
    y,
    width: text === "Bio Äpfel" ? 0.3 : 0.1,
    height: 0.02,
    page,
    ...(withConfidence ? { confidence: 0.95, alternatives: [] } : {}),
  });

  return [
    observation("Kaufland", 0.1, 0.9),
    observation("SUMME", 0.1, 0.2),
    observation("3,49", 0.8, 0.2),
    observation("Bio Äpfel", 0.1, 0.5, 2),
    observation("3,49", 0.8, 0.5, 2),
    observation("EUR", 0.1, 0.85),
  ];
}

test("shared OCR parser preserves receipt arithmetic, retailer identity and source coordinates", () => {
  const draft = buildReceiptDraftFromOcrResult({
    provider: "apple-vision-ios",
    coordinateSystem: "normalized-bottom-left",
    observations: receiptObservations(true),
  }, "draft:shared-ocr");

  assert.equal(draft.storeName, "Kaufland");
  assert.equal(draft.printedTotal?.minor, 349);
  assert.equal(draft.lines[0]?.paidAmount.minor, 349);
  assert.equal(draft.lines[0]?.productId, "ocr:7a0c153b04f2fd4b2110");
  assert.equal(draft.lines[0]?.confidence, 0.95);
  assert.equal(receiptLineApprovalState(draft, draft.lines[0]!), "ready");
  assert.equal(draft.lines[0]?.sourceRegion?.page, 2);
  assert.equal(draft.lines[0]?.sourceRegion?.y, 0.48);
  assert.equal(draft.parser.provider, "apple-vision-ios");
  assert.equal(draft.parser.version, RECEIPT_OCR_PARSER_VERSION);
});

test("OCR results without engine confidence remain usable without fabricated confidence", () => {
  const draft = buildReceiptDraftFromOcrResult({
    provider: "google-mlkit-android",
    coordinateSystem: "normalized-bottom-left",
    observations: receiptObservations(false),
  }, "draft:ocr-no-confidence");

  assert.equal(draft.lines[0]?.paidAmount.minor, 349);
  assert.equal(draft.lines[0]?.confidence, undefined);
  assert.equal(receiptLineApprovalState(draft, draft.lines[0]!), "ready");
});

test("explicit zero OCR confidence is preserved and keeps the stock line in review", () => {
  const observations = receiptObservations(true);
  const amount = observations.find((observation) => observation.text === "3,49" && observation.y === 0.5);
  assert.ok(amount);
  amount.confidence = 0;

  const draft = buildReceiptDraftFromOcrResult({
    provider: "google-mlkit-android",
    coordinateSystem: "normalized-bottom-left",
    observations,
  }, "draft:ocr-zero-confidence");
  const line = draft.lines[0];
  assert.ok(line);
  assert.equal(line.confidence, 0);
  assert.equal(receiptLineApprovalState(draft, line), "requires_review");
});

test("small positive OCR confidence is preserved and keeps the stock line in review", () => {
  const observations = receiptObservations(true);
  const amount = observations.find((observation) => observation.text === "3,49" && observation.y === 0.5);
  assert.ok(amount);
  amount.confidence = 0.01;

  const draft = buildReceiptDraftFromOcrResult({
    provider: "google-mlkit-android",
    coordinateSystem: "normalized-bottom-left",
    observations,
  }, "draft:ocr-low-confidence");
  const line = draft.lines[0];
  assert.ok(line);
  assert.equal(line.confidence, 0.01);
  assert.equal(receiptLineApprovalState(draft, line), "requires_review");
});

test("printed receipt total is never used to invent a missing item amount", () => {
  const observations = receiptObservations(true);
  const amount = observations.find((observation) => observation.text === "3,49" && observation.y === 0.5);
  assert.ok(amount);
  amount.text = "1,2";

  assert.throws(
    () => buildReceiptDraftFromOcrResult({
      provider: "google-mlkit-android",
      coordinateSystem: "normalized-bottom-left",
      observations,
    }, "draft:ocr-missing-charge"),
    /OCR could not determine the amount for Bio Äpfel/,
  );
});

test("adjacent OCR fragments form one product row even when observations arrive reversed", () => {
  const observations = receiptObservations(true).flatMap((observation) => observation.text === "Bio Äpfel"
    ? [
      { ...observation, text: "Äpfel", x: 0.215, width: 0.185 },
      { ...observation, text: "Bio", width: 0.11 },
    ]
    : [observation]).reverse();
  const draft = buildReceiptDraftFromOcrResult({
    provider: "google-mlkit-android",
    coordinateSystem: "normalized-bottom-left",
    observations,
  }, "draft:ocr-split-description");

  assert.equal(draft.lines.length, 1);
  assert.equal(draft.lines[0]?.rawText, "Bio Äpfel");
  assert.equal(draft.lines[0]?.paidAmount.minor, 349);
  assert.ok(Math.abs((draft.lines[0]?.sourceRegion?.width ?? 0) - 0.3) < 1e-10);
  assert.equal(receiptLineApprovalState(draft, draft.lines[0]!), "ready");
});

test("an additional unmatched monetary row is rejected instead of silently ignored", () => {
  const observations = [...receiptObservations(true), {
    text: "0,50", x: 0.8, y: 0.4, width: 0.1, height: 0.02, page: 2, confidence: 1,
  }];
  assert.throws(() => buildReceiptDraftFromOcrResult({
    provider: "google-mlkit-android",
    coordinateSystem: "normalized-bottom-left",
    observations,
  }, "draft:ocr-extra-charge"), /OCR found 1 receipt labels and 2 charge rows/);
});

test("two competing complete prices on a row are rejected", () => {
  const observations = [...receiptObservations(true), {
    text: "0,50", x: 0.92, y: 0.5, width: 0.06, height: 0.02, page: 2, confidence: 1,
  }];
  assert.throws(() => buildReceiptDraftFromOcrResult({
    provider: "google-mlkit-android",
    coordinateSystem: "normalized-bottom-left",
    observations,
  }, "draft:ocr-ambiguous-charge"), /OCR found competing numeric observations for Bio Äpfel/);
});

test("product text and a charge observed on different pages cannot be paired", () => {
  const observations = receiptObservations(true);
  observations.find((observation) => observation.text === "3,49" && observation.y === 0.5)!.page = 1;
  assert.throws(() => buildReceiptDraftFromOcrResult({
    provider: "google-mlkit-android",
    coordinateSystem: "normalized-bottom-left",
    observations,
  }, "draft:ocr-cross-page"), /OCR cannot pair a charge from another page/);
});

test("multiplier arithmetic associates a continuation with the priced product, not the preceding label", () => {
  const observations = receiptObservations(true).map((observation) => observation.y === 0.2 && observation.text === "3,49"
    ? { ...observation, text: "3,99" }
    : observation);
  observations.push(
    { text: "Brot", x: 0.1, y: 0.45, width: 0.15, height: 0.02, page: 2, confidence: 1 },
    { text: "0,50", x: 0.8, y: 0.45, width: 0.1, height: 0.02, page: 2, confidence: 1 },
    { text: "2 * 0,25", x: 0.25, y: 0.47, width: 0.12, height: 0.02, page: 2, confidence: 1 },
  );
  const draft = buildReceiptDraftFromOcrResult({
    provider: "google-mlkit-android", coordinateSystem: "normalized-bottom-left", observations,
  }, "draft:multiplier-next-product");
  assert.deepEqual(draft.lines.map((line) => line.explicitCount), [undefined, 2]);
  assert.deepEqual(draft.lines.map((line) => line.acquisitionQuantity?.value), [1, 2]);
});

test("uncertain or zero-confidence multiplier evidence cannot make a stock quantity ready", () => {
  for (const [price, multiplier, confidence, expectedConfidence] of [
    ["3,49", "2 * 1,70", 1, 0.2],
    ["3,50", "2 * 1,75", 0, 0],
  ] as const) {
    const observations = receiptObservations(true).map((observation) => observation.text === "3,49"
      ? { ...observation, text: price }
      : observation);
    observations.push({
      text: multiplier, x: 0.25, y: 0.49, width: 0.13, height: 0.02,
      page: 2, confidence,
    });
    const draft = buildReceiptDraftFromOcrResult({
      provider: "google-mlkit-android", coordinateSystem: "normalized-bottom-left", observations,
    }, `draft:uncertain-multiplier-${confidence}`);
    assert.equal(draft.lines[0]?.explicitCount, 2);
    assert.equal(draft.lines[0]?.confidence, expectedConfidence);
    assert.equal(receiptLineApprovalState(draft, draft.lines[0]!), "requires_review");
  }
});

test("shared OCR parser rejects an unsupported coordinate convention", () => {
  const result = {
    provider: "test",
    coordinateSystem: "normalized-top-left",
    observations: receiptObservations(true),
  } as unknown as Parameters<typeof buildReceiptDraftFromOcrResult>[0];

  assert.throws(
    () => buildReceiptDraftFromOcrResult(result, "draft:wrong-coordinates"),
    /Unsupported receipt OCR coordinate system/,
  );
});

test("confirmed Android purchase day is stable across replay dates", (context) => {
  const result = {
    provider: "android-mlkit-latin",
    coordinateSystem: "normalized-bottom-left" as const,
    observations: receiptObservations(true).map((observation) => ({ ...observation, page: 0 })),
  };
  context.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 18) });
  const parse = () => buildReceiptDraftFromOcrResult(result, "draft:android", "2026-11-15T12:00:00.000Z");
  const original = parse();
  assert.equal(original.purchasedAt, "2026-11-15T12:00:00.000Z");
  context.mock.timers.tick(86_400_000);
  assert.deepEqual(parse(), original);
});

test("price-column diagnostics require independent total evidence and cannot return an approvable draft", () => {
  const result = {
    provider: "android-mlkit-latin",
    coordinateSystem: "normalized-bottom-left" as const,
    observations: receiptObservations(true).map((entry) => ({ ...entry, page: 0 })),
  };
  const preview = previewReceiptPriceColumn(result, 0.7);
  assert.equal(preview.lines[0]?.paidAmount.minor, 349);
  assert.equal("id" in preview, false);
  assert.equal("productId" in preview.lines[0]!, false);
  assert.throws(() => previewReceiptPriceColumn(result, Number.NaN), /Invalid receipt price column/);
  const lastItemAboveTotal = result.observations.map((entry) =>
    entry.y === 0.5 ? { ...entry, y: 0.215 } : entry);
  assert.throws(() => previewReceiptPriceColumn({
    ...result,
    observations: lastItemAboveTotal.filter((entry) => entry.text !== "3,49" || entry.y !== 0.2),
  }, 0.7), /requires a printed total/);
  assert.throws(() => previewReceiptPriceColumn({
    ...result, observations: [...result.observations, { ...result.observations[2]!, text: "3,50" }],
  }, 0.7), /requires a printed total/);
});

test("Android rejects a doubled basket when a repeated footer amount is paired as an item", () => {
  const box = (text: string, x: number, y: number) => ({ text, x, y, width: 0.1, height: 0.01, confidence: 0.5 });
  const result = {
    provider: "android-mlkit-latin", coordinateSystem: "normalized-bottom-left" as const,
    observations: [
      box("EUR", 0.7, 0.8), box("Milk", 0.1, 0.6), box("1,50 A", 0.7, 0.6),
      box("Bag", 0.1, 0.23), box("1,50", 0.7, 0.22),
      box("Sume", 0.1, 0.2), box("1,50", 0.7, 0.19), box("Kartenzahlung", 0.1, 0.17),
    ],
  };
  assert.throws(() => buildReceiptDraftFromOcrResult(result, "draft"), /printed total in the final item/);
  const control = structuredClone(result);
  control.observations[4]!.text = "1,50 B";
  control.observations[6]!.text = "3,00";
  const draft = buildReceiptDraftFromOcrResult(control, "draft");
  assert.equal(draft.lines.length, 2);
  assert.equal(draft.parser.version, "android-ordered-columns-v6");
  assert.equal(draft.printedTotal, null);
});

test("balanced column prices still reject a charge nearer the adjacent row", () => {
  const observation = (text: string, x: number, y: number) => ({
    text, x, y, width: 0.1, height: 0.04, page: 0,
  });
  const result = {
    provider: "android-mlkit-latin",
    coordinateSystem: "normalized-bottom-left" as const,
    observations: [
      observation("EUR", 0.7, 0.80),
      observation("A", 0.1, 0.70), observation("1,00", 0.7, 0.70),
      observation("B", 0.1, 0.56), observation("2,00", 0.7, 0.615),
      observation("C", 0.1, 0.51), observation("3,00", 0.7, 0.51),
      observation("SUMME", 0.1, 0.2), observation("6,00", 0.7, 0.2),
    ],
  };
  assert.throws(() => previewReceiptPriceColumn(result, 0.65), /Competing rows/);
});

test("Android retains the exact paired price region in display coordinates without changing Vision regions", () => {
  const observations = receiptObservations(true).map((entry) => ({ ...entry, page: 0 }));
  const charge = observations[4]!;
  charge.y += 0.01;
  const parse = (provider: string) => buildReceiptDraftFromOcrResult({
    provider, observations, coordinateSystem: "normalized-bottom-left",
  }, "draft:paired-regions").lines[0]!.sourceRegion!;
  const label = parse("android-mlkit-latin");
  assert.equal(label.y, 0.48);
  assert.deepEqual(label.price, { page: 0, x: charge.x, y: 1 - charge.y - charge.height,
    width: charge.width, height: charge.height });
  assert.equal(parse("vision-macos").price, undefined);
});

test("package hints reject collapsed unit fragments without changing the product or its charge", () => {
  for (const [label, expected] of [
    ["Yogurt 850G0G", undefined], ["Yogurt 850G10G", undefined], ["Milk 0L", undefined],
    ["Milk 0 x 250ml", undefined], ["Milk 3 x 0ml", undefined],
    ["Yogurt 850G", { value: 850, unit: "g" }], ["Yogurt 0,85kg", { value: 0.85, unit: "kg" }],
    ["Yogurt 6 × 90 g", { value: 540, unit: "g" }],
    ["Juice 3x0,1 L", { value: 0.3, unit: "l" }],
    ["Milk 2x3x250ml", undefined], ["Yogurt 300–500 g", undefined],
    ["Beans 400 g drained 240 g", undefined], ["Butter 82% 250 g", { value: 250, unit: "g" }],
    ["Milk 3 x 250ml", { value: 750, unit: "ml" }],
  ] as const) {
    const observations = receiptObservations(true);
    observations[3]!.text = label;
    const draft = buildReceiptDraftFromOcrResult({
      provider: "android-mlkit-latin", coordinateSystem: "normalized-bottom-left", observations,
    }, "draft:package");
    assert.equal(draft.lines[0]!.rawText, label);
    assert.deepEqual(draft.lines[0]!.packageQuantity, expected, label);
    assert.equal(draft.lines[0]!.paidAmount.minor, 349);
  }
});
