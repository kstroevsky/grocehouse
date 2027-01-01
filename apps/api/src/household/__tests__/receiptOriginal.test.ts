import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { edekaReceipt } from "@groceries/testing";
import { createTestServer } from "../../testing/testServer.js";
import { createLocalReceiptMediaStore } from "../../receipts/receiptMediaStore.js";
import { nativeReceiptSubmission, nativeReceiptBytes } from "../../testing/nativeReceiptFixture.js";
import { importHouseholdTransferBackup } from "../householdBackupImport.js";
import { decodeHouseholdTransferBackup, streamHouseholdTransferBackup } from "../householdTransferBackup.js";
import { createHouseholdTransferPendingState } from "../householdTransferPendingState.js";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("paired receipt evidence survives retry and streamed transfer without replacing either file", async t => {
  const root = await mkdtemp(join(tmpdir(), "paired-receipt-"));
  const media = createLocalReceiptMediaStore(join(root, "source"));
  const restored = createLocalReceiptMediaStore(join(root, "restored"));
  const analyzed: Buffer[] = [];
  const source = await createTestServer({ routeDependencies: {
    receiptMediaStore: media,
    receiptExtractor: async (bytes, id) => {
      analyzed.push(bytes);
      return { ...edekaReceipt, id, lines: edekaReceipt.lines.map(line => ({ ...line })) };
    },
    receiptExtractorIdentity: { provider: "test", parserVersion: "1" },
  } });
  const databaseUrl = process.env.GROCERIES_HOUSEHOLD_POSTGRES_URL;
  const target = await createTestServer({ databaseUrl, resetDatabase: Boolean(databaseUrl),
    routeDependencies: { receiptMediaStore: restored } });
  t.after(async () => {
    await source.app.close();
    await target.app.close();
    await rm(root, { recursive: true, force: true });
  });

  // Synthetic HEIC container header. The original is opaque to OCR.
  const original = Buffer.from("000000146674797068656963000000006d696631000000096d64617401", "hex");
  const metadata = nativeReceiptSubmission();
  function submit(bytes?: Buffer, digest = bytes && sha(bytes), native = true) {
    const boundary = "----paired-receipt";
    const payload = Buffer.concat([
      ...(native ? [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${JSON.stringify(metadata)}\r\n`)] : []),
      ...(bytes ? [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="original"; filename="source.heic"\r\nContent-Type: image/heic\r\n\r\n`),
        bytes, Buffer.from("\r\n")] : []),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="receipt.png"\r\nContent-Type: image/png\r\n\r\n`),
      nativeReceiptBytes, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return source.app.inject({ method: "POST", url: native ? "/receipt-drafts/from-observations" : "/receipt-drafts/from-image?intakeId=image-pair-001", payload,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}`, ...(digest && { "x-receipt-original-sha256": digest }) } });
  }
  assert.equal((await submit(Buffer.from("invalid"))).statusCode, 415);
  assert.equal((await submit(original, "a".repeat(64))).statusCode, 422);
  assert.equal((await source.db.query("SELECT id FROM receipt_sources")).rows.length, 0);
  const first = await submit(original);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal((await submit(original)).statusCode, 200);
  assert.equal((await submit()).statusCode, 409);
  assert.equal((await submit(Buffer.concat([original, Buffer.from("different")]))).statusCode, 409);

  const chunks = [];
  for await (const chunk of streamHouseholdTransferBackup(source.db, media, "household:legacy",
    createHouseholdTransferPendingState("member:legacy", []))) chunks.push(chunk);
  const archive = JSON.parse(Buffer.concat(chunks).toString());
  const backup = decodeHouseholdTransferBackup(archive, "household:legacy");
  assert.equal(backup.tables.receipt_sources.length, 2);
  assert.equal(backup.media.objects.length, 2);
  await importHouseholdTransferBackup(target.db, restored, backup);
  assert.equal((await importHouseholdTransferBackup(target.db, restored, backup)).insertedRecords, 0);
  for (const object of backup.media.objects) {
    assert.deepEqual(await restored.read(object.storageKey, object.sha256),
      object.sha256 === sha(original) ? original : nativeReceiptBytes);
  }
  const status = await target.app.inject({ method: "GET", url: `/receipt-intakes/${metadata.intakeId}` });
  assert.equal(status.json().intake.originalSha256, sha(original));
  assert.equal(status.json().intake.source.sha256, sha(nativeReceiptBytes));
  assert.deepEqual(analyzed, []);
  const imageOnly = await submit(original, sha(original), false);
  assert.equal(imageOnly.statusCode, 200, imageOnly.body);
  assert.deepEqual(analyzed, [nativeReceiptBytes]);
  archive.tables.receipt_sources = archive.tables.receipt_sources.filter((row: { kind: string }) => row.kind !== "heic-original");
  archive.recordCounts.receipt_sources = 1;
  assert.throws(() => decodeHouseholdTransferBackup(archive), /missing its original/);
});
