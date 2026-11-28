import assert from "node:assert/strict";
import test from "node:test";
import { base64ToBytes, bytesToBase64, createSha256Digest, sha256Hex } from "../transferBytes";

test("transfer byte codec uses canonical base64", () => {
  const bytes = Uint8Array.from([0, 1, 2, 253, 254, 255, 10]);
  const encoded = bytesToBase64(bytes);
  assert.equal(encoded, "AAEC/f7/Cg==");
  assert.deepEqual(base64ToBytes(encoded), bytes);
  assert.throws(() => base64ToBytes("AAEC/f7/Cg="), /invalid base64|non-canonical base64/);
});

test("transfer SHA-256 supports incremental archive hashing", () => {
  assert.equal(
    sha256Hex(new TextEncoder().encode("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  const digest = createSha256Digest();
  digest.update(new TextEncoder().encode("a"));
  digest.update(new TextEncoder().encode("bc"));
  assert.equal(
    digest.hex(),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});
