import assert from "node:assert/strict";
import test from "node:test";
import {
  jpegReceiptFileName,
  receiptImageUploadDecision,
} from "../receiptImageFormat";

test("receipt upload type follows JPEG and PNG bytes instead of the filename", () => {
  assert.deepEqual(
    receiptImageUploadDecision(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]), "receipt.png"),
    { contentType: "image/jpeg", normalizeToJpeg: false },
  );
  assert.deepEqual(
    receiptImageUploadDecision(
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      "receipt.jpg",
    ),
    { contentType: "image/png", normalizeToJpeg: false },
  );
});

test("Apple HEIC and HEIF brands are normalized to JPEG before upload", () => {
  const heic = Uint8Array.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70,
    0x68, 0x65, 0x69, 0x63,
    0x00, 0x00, 0x00, 0x00,
    0x6d, 0x69, 0x66, 0x31,
  ]);
  const compatibleHeic = Uint8Array.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70,
    0x6d, 0x69, 0x66, 0x31,
    0x00, 0x00, 0x00, 0x00,
    0x68, 0x65, 0x69, 0x78,
  ]);

  assert.deepEqual(receiptImageUploadDecision(heic, "IMG_0001.HEIC"), {
    contentType: "image/jpeg",
    normalizeToJpeg: true,
  });
  assert.deepEqual(receiptImageUploadDecision(compatibleHeic, "IMG_0002"), {
    contentType: "image/jpeg",
    normalizeToJpeg: true,
  });
});

test("legacy uploads keep filename-based MIME fallback when bytes cannot be identified", () => {
  assert.deepEqual(receiptImageUploadDecision(new Uint8Array(), "legacy.png"), {
    contentType: "image/png",
    normalizeToJpeg: false,
  });
  assert.deepEqual(receiptImageUploadDecision(new Uint8Array(), "legacy.jpg"), {
    contentType: "image/jpeg",
    normalizeToJpeg: false,
  });
});

test("normalized receipt names use a JPEG extension", () => {
  assert.equal(jpegReceiptFileName("Receipt.HEIC"), "Receipt.jpg");
  assert.equal(jpegReceiptFileName("scan"), "scan.jpg");
  assert.equal(jpegReceiptFileName("   "), "receipt.jpg");
});
