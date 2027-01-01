import assert from "node:assert/strict";
import test from "node:test";
import { normalizedReceiptOcrResultSchema } from "../receiptOcr.js";

const validResult = {
  provider: "google-mlkit-android",
  coordinateSystem: "normalized-bottom-left",
  observations: [{ text: "Bio Äpfel", x: 0.1, y: 0.2, width: 0.3, height: 0.1 }],
};

test("normalized OCR contract accepts missing engine confidence and alternatives", () => {
  const parsed = normalizedReceiptOcrResultSchema.parse(validResult);
  assert.equal(parsed.observations[0]?.confidence, undefined);
  assert.equal(parsed.observations[0]?.alternatives, undefined);
});

test("normalized OCR contract enforces coordinate convention and page bounds", () => {
  assert.throws(() => normalizedReceiptOcrResultSchema.parse({
    ...validResult,
    coordinateSystem: "normalized-top-left",
  }));
  assert.throws(() => normalizedReceiptOcrResultSchema.parse({
    ...validResult,
    observations: [{ ...validResult.observations[0], x: 0.9, width: 0.2 }],
  }));
});

test("normalized OCR contract bounds confidence and rejects draft-shaped payloads", () => {
  assert.throws(() => normalizedReceiptOcrResultSchema.parse({
    ...validResult,
    observations: [{ ...validResult.observations[0], confidence: 1.1 }],
  }));
  assert.throws(() => normalizedReceiptOcrResultSchema.parse({
    ...validResult,
    draft: { id: "client-controlled" },
  }));
});
