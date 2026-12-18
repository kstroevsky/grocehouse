import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReceiptDraftFromOcrResult,
  RECEIPT_OCR_PARSER_VERSION,
  type NormalizedReceiptOcrObservation,
} from "../receiptOcr.js";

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
    observation("3,49", 0.8, 0.5),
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
