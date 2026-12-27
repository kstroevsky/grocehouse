import assert from "node:assert/strict";
import test from "node:test";
import { hasReceiptImageEnd } from "../receiptImageUpload.js";

function word(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

const jpeg = Buffer.from("ffd8ffe00004ffd9ffda00021122ffd9", "hex");
const first = Buffer.concat([word(1), word(1), Buffer.from("x123")]);
const second = Buffer.concat([word(2), word(1), Buffer.from("y45")]);
const index = Buffer.concat([
  Buffer.from("SEFH"), word(107), word(2),
  word(1), word(first.length + second.length), word(first.length),
  word(2), word(second.length), word(second.length),
  word(36), Buffer.from("SEFT"),
]);
const image = Buffer.concat([jpeg, first, second, index]);

test("receipt JPEG accepts a complete contiguous Samsung metadata tail without altering bytes", () => {
  const before = Buffer.from(image);
  assert.ok(hasReceiptImageEnd("image/jpeg", jpeg));
  assert.ok(hasReceiptImageEnd("image/jpeg", image));
  assert.deepEqual(image, before);
  assert.equal(hasReceiptImageEnd("image/png", image), false);
});

test("receipt JPEG rejects incomplete metadata, gaps, oversize offsets and missing primary EOI", () => {
  for (let n = jpeg.length + 1; n < image.length; n++) {
    assert.equal(hasReceiptImageEnd("image/jpeg", image.subarray(0, n)), false);
  }
  for (const offset of [0, 8, 12, 16, 20, 28, 32, 36]) {
    const bad = Buffer.from(image);
    bad.writeUInt32LE(0xffffffff, bad.length - index.length + offset);
    assert.equal(hasReceiptImageEnd("image/jpeg", bad), false);
  }
  for (const prefix of [jpeg.subarray(0, -2), Buffer.concat([jpeg, Buffer.from("gap")])]) {
    assert.equal(hasReceiptImageEnd("image/jpeg", Buffer.concat([prefix, first, second, index])), false);
  }
});
