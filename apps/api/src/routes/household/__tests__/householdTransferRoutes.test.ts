import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";
import type { Database } from "../../../db/client.js";
import type { AccessContext } from "../../../household/accessContext.js";
import type {
  HouseholdTransferImportReader,
  HouseholdTransferStore,
} from "../../../household/householdTransferStoreShared.js";
import { HOUSEHOLD_BACKUP_KIND } from "../../../household/householdBackup.js";
import {
  decodeHouseholdTransferBackup,
  householdTransferPendingMediaDescriptors,
  HOUSEHOLD_TRANSFER_FORMAT_VERSION,
  HOUSEHOLD_TRANSFER_MEDIA_CONTENT,
  HOUSEHOLD_TRANSFER_TABLES,
} from "../../../household/householdTransferBackup.js";
import { readHouseholdTransferJson } from "../../../household/householdTransferImportJson.js";
import { createHouseholdTransferPendingState } from "../../../household/householdTransferPendingState.js";
import type { ReceiptMediaStore } from "../../../receipts/receiptMediaStore.js";
import { registerHouseholdTransferRoutes } from "../householdTransferRoutes.js";

const access: AccessContext = {
  householdId: "household:transfer-route-test",
  memberId: "member:transfer-route-test",
};

function pendingPayloadHash(payloadJson: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < payloadJson.length; index += 1) {
    hash ^= payloadJson.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function createReader(archive: Buffer, chunkSize = 997): HouseholdTransferImportReader {
  function readRange(start: number, end: number): AsyncIterable<Buffer> {
    return (async function* () {
      for (let offset = start; offset < end;) {
        const next = Math.min(offset + chunkSize, end);
        yield archive.subarray(offset, next);
        offset = next;
      }
    })();
  }

  return {
    sizeBytes: archive.length,
    chunks: readRange(0, archive.length),
    readRange,
  };
}

test("pending media download accepts the raw base64 range returned by import finalization", async () => {
  const media = Buffer.alloc(65_539, 0x7f);
  const sha256 = createHash("sha256").update(media).digest("hex");
  const encoded = media.toString("base64");
  const operationId = "receipt-transfer-0001";
  const payloadJson = "{}";
  const pendingState = createHouseholdTransferPendingState(access.memberId, [{
    operationId,
    kind: "receipt_draft_create",
    payloadJson,
    payloadHash: pendingPayloadHash(payloadJson),
    eventAt: "2026-12-07T00:00:00.000Z",
    state: "pending",
    attempts: 0,
    lastError: null,
    createdAt: "2026-12-07T00:00:00.000Z",
  }]);
  const tables = Object.fromEntries(HOUSEHOLD_TRANSFER_TABLES.map((table) => [
    table,
    table === "households"
      ? [{ id: access.householdId, display_name: "Transfer route test", created_at: "2026-12-07T00:00:00.000Z" }]
      : table === "members"
        ? [{ id: access.memberId, display_name: "Transfer route test member", created_at: "2026-12-07T00:00:00.000Z" }]
        : table === "household_memberships"
          ? [{ household_id: access.householdId, member_id: access.memberId, joined_at: "2026-12-07T00:00:00.000Z" }]
          : [],
  ]));
  const archive = Buffer.from(JSON.stringify({
    kind: HOUSEHOLD_BACKUP_KIND,
    formatVersion: HOUSEHOLD_TRANSFER_FORMAT_VERSION,
    exportedAt: "2026-12-07T00:00:00.000Z",
    householdId: access.householdId,
    media: { content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT, objects: [] },
    pendingState,
    metadata: { store: "München 🥨" },
    pendingMedia: {
      content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT,
      objects: [{ operationId, kind: "receipt_draft_create", sha256, sizeBytes: media.length, bytesBase64: encoded }],
    },
    recordCounts: Object.fromEntries(HOUSEHOLD_TRANSFER_TABLES.map((table) => [
      table,
      table === "households" || table === "members" || table === "household_memberships" ? 1 : 0,
    ])),
    tables,
  }));
  const parsed = await readHouseholdTransferJson(createReader(archive));
  const backup = decodeHouseholdTransferBackup(parsed, access.householdId);
  const descriptor = householdTransferPendingMediaDescriptors(backup, access.memberId)[0]!;
  const { start, end } = descriptor.archiveRange;
  assert.equal(archive[start - 1], 0x22);
  assert.equal(archive[end], 0x22);
  assert.equal(archive.subarray(start, end).toString("ascii"), encoded);
  const transferStore = {
    async openImport(householdId: string, sessionId: string) {
      assert.equal(householdId, access.householdId);
      assert.equal(sessionId, "import-session");
      return createReader(archive);
    },
  } as unknown as HouseholdTransferStore;
  const app = Fastify({ logger: false });

  registerHouseholdTransferRoutes(app, {
    db: {} as Database,
    accessFor: () => access,
    apiError: (statusCode, message) => Object.assign(new Error(message), { statusCode }),
    receiptMediaStore: {} as ReceiptMediaStore,
    transferStore,
  });

  try {
    const response = await app.inject({
      method: "GET",
      url: `/household/transfer/imports/import-session/pending-media/${operationId}?start=${start}&end=${end}&sizeBytes=${media.length}&sha256=${sha256}`,
    });

    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["content-type"], "application/octet-stream");
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.rawPayload, media);

    const mismatchedRange = await app.inject({
      method: "GET",
      url: `/household/transfer/imports/import-session/pending-media/${operationId}?start=${start + 1}&end=${end}&sizeBytes=${media.length}&sha256=${sha256}`,
    });
    assert.equal(mismatchedRange.statusCode, 400);

    const unknownOperation = await app.inject({
      method: "GET",
      url: `/household/transfer/imports/import-session/pending-media/unknown-operation?start=${start}&end=${end}&sizeBytes=${media.length}&sha256=${sha256}`,
    });
    assert.equal(unknownOperation.statusCode, 404);
  } finally {
    await app.close();
  }
});
