// Only called by the local pilot rehearsal against its disposable PostgreSQL and R2 stores.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { receiptMediaStorageKey, receiptMediaSha256 } from "../apps/api/src/receipts/receiptMediaIntegrity.ts";
import { HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES } from "../apps/api/src/household/householdTransferStoreShared.ts";

export async function rehearseTransferCapacity(db, runtime, send) {
  const media = await runtime.getR2Bucket("RECEIPT_MEDIA");
  const staging = await runtime.getR2Bucket("HOUSEHOLD_TRANSFER");
  const size = 6_363_318;
  const originals = [];
  async function seed(index) {
    // Synthetic, high-entropy bytes exercise retention and hashing, not image recognition.
    const bytes = randomBytes(size);
    const digest = receiptMediaSha256(bytes);
    const key = receiptMediaStorageKey(digest);
    await media.put(key, bytes);
    await db.query(
      `INSERT INTO receipt_sources(id,household_id,kind,original_name,sha256,retention_state,
         media_storage_key,media_content_type,media_size_bytes,created_at)
       VALUES($1,'other','image','capacity.jpg',$2,'active',$3,'image/jpeg',$4,now())`,
      ["capacity-" + index, digest, key, size],
    );
    originals.push({ key, digest });
  }

  console.log("CAP seed");
  for (let i = 0; i < 15; i++) await seed(i);
  const body = { pendingOperations: [] };
  console.log("CAP export");
  const exportStart = performance.now();
  const { transfer } = await send("/household/transfer/exports", { body });
  assert.ok(transfer.sizeBytes > 15 * Math.ceil(size / 3) * 4 && transfer.sizeBytes <= HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES);
  console.log("PASS export", transfer.sizeBytes, "bytes", transfer.chunkCount, "chunks", Math.round(performance.now() - exportStart), "ms");

  console.log("CAP relay");
  const staged = await send("/household/transfer/imports", {
    body: { sizeBytes: transfer.sizeBytes, sha256: transfer.sha256 },
  });
  const path = "/household/transfer/imports/" + staged.transfer.sessionId;
  const hash = createHash("sha256");
  for (let i = 0; i < transfer.chunkCount; i++) {
    const { chunk } = await send(`/household/transfer/exports/${transfer.sessionId}/chunks/${i}`);
    const bytes = Buffer.from(chunk.bytesBase64, "base64");
    assert.equal(receiptMediaSha256(bytes), chunk.sha256);
    hash.update(bytes);
    await send(path + "/chunks/" + i, { method: "PUT", body: { bytesBase64: chunk.bytesBase64 } });
  }
  assert.equal(hash.digest("hex"), transfer.sha256);

  // Force a real rehydration instead of reusing already stored originals.
  await db.query("DELETE FROM receipt_sources WHERE household_id='other' AND id LIKE 'capacity-%'");
  await media.delete(originals.map(o => o.key));
  console.log("CAP restore");
  const restoreStart = performance.now();
  const { result } = await send(path + "/finalize", { method: "POST" });
  assert.equal(result.insertedByTable.receipt_sources, originals.length);
  console.log("PASS import finalized in", Math.round(performance.now() - restoreStart), "ms");
  console.log("CAP verify");
  for (const { key, digest } of originals) {
    const restored = await media.get(key);
    assert.equal(restored?.size, size);
    assert.equal(receiptMediaSha256(Buffer.from(await restored.arrayBuffer())), digest);
  }
  console.log("PASS restored all originals", originals.length * size, "bytes");

  await seed(15);
  const keys = async () => {
    const page = await staging.list();
    assert.equal(page.truncated, false);
    return page.objects.map(o => o.key);
  };
  const before = await keys();
  console.log("CAP oversize");
  const start = performance.now();
  const rejected = await send("/household/transfer/exports", { body, status: 413 });
  assert.ok(!rejected.transfer);
  assert.match(rejected.message, /128 MiB transfer limit/);
  assert.deepEqual(await keys(), before);
  console.log("PASS oversized export left no staged data", Math.round(performance.now() - start), "ms", rejected);
}
