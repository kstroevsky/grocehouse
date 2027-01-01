import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import type { Database } from "../../../db/client.js";
import type { AccessContext } from "../../../household/accessContext.js";
import type {
  HouseholdTransferImportReader,
  HouseholdTransferStore,
} from "../../../household/householdTransferStoreShared.js";
import { HOUSEHOLD_BACKUP_KIND } from "../../../household/householdBackup.js";
import { createLocalHouseholdTransferStore } from "../../../household/householdTransferStore.js";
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

test("export route forwards the incoming abort signal to archive and transfer storage", async () => {
  const controller = new AbortController();
  const reason = new Error("export request disconnected");
  let observedSignal: AbortSignal | undefined;
  const transferStore = {
    async createExport(_householdId: string, archive: AsyncIterable<Buffer>, signal?: AbortSignal) {
      observedSignal = signal;
      controller.abort(reason);
      await assert.rejects(archive[Symbol.asyncIterator]().next(), (error: unknown) => error === reason);
      throw reason;
    },
  } as unknown as HouseholdTransferStore;
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (request) => {
    Object.defineProperty(request, "signal", { value: controller.signal });
  });
  registerHouseholdTransferRoutes(app, {
    db: {} as Database,
    recheckAccess: async () => assert.fail("Unexpected import transaction"),
    accessFor: () => access,
    apiError: (statusCode, message) => Object.assign(new Error(message), { statusCode }),
    receiptMediaStore: {} as ReceiptMediaStore,
    transferStore,
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/household/transfer/exports",
      payload: {},
    });
    assert.equal(response.statusCode, 500);
    assert.match(response.body, /export request disconnected/);
    assert.equal(observedSignal, controller.signal);
  } finally {
    await app.close();
  }
});

test("export input status resumes uploaded chunks and isolates the input from other members and imports", async () => {
  const root = await mkdtemp(join(tmpdir(), "export-input-status-"));
  const app = Fastify({ logger: false });
  let requestAccess = access;
  registerHouseholdTransferRoutes(app, {
    db: {} as Database,
    recheckAccess: async () => assert.fail("Unexpected import transaction"),
    accessFor: () => requestAccess,
    apiError: (statusCode, message) => Object.assign(new Error(message), { statusCode }),
    receiptMediaStore: {} as ReceiptMediaStore,
    transferStore: createLocalHouseholdTransferStore(root),
  });
  try {
    const bytes = Buffer.from("export input");
    const created = await app.inject({ method: "POST", url: "/household/transfer/export-inputs", payload: {
      sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    } });
    assert.equal(created.statusCode, 200, created.body);
    const { sessionId } = created.json().transfer;
    const url = `/household/transfer/export-inputs/${sessionId}`;
    const initial = await app.inject({ method: "GET", url });
    assert.equal(initial.statusCode, 200, initial.body);
    assert.deepEqual(initial.json().transfer.missingChunkIndexes, [0]);
    const uploaded = await app.inject({ method: "PUT", url: `${url}/chunks/0`, payload: { bytesBase64: bytes.toString("base64") } });
    assert.equal(uploaded.statusCode, 200, uploaded.body);
    const resumed = await app.inject({ method: "GET", url });
    assert.equal(resumed.statusCode, 200, resumed.body);
    assert.deepEqual(resumed.json().transfer.receivedChunkIndexes, [0]);
    assert.deepEqual(resumed.json().transfer.missingChunkIndexes, []);
    assert.equal(resumed.json().transfer.complete, true);
    assert.equal((await app.inject({ method: "GET", url: `/household/transfer/imports/${sessionId}` })).statusCode, 404);
    requestAccess = { ...access, memberId: "member:other" };
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 404);
    requestAccess = { ...access, householdId: "household:other" };
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 404);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("pending media download validates member ownership, descriptor range and staged media integrity", async () => {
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
    departedMemberIds: [],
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
  let requestAccess = access;
  let corruptMediaRange = false;
  let revoked = false;
  const transferStore = {
    async openImport(householdId: string, sessionId: string) {
      assert.equal(householdId, access.householdId);
      assert.equal(sessionId, "import-session");
      const reader = createReader(archive);
      if (!corruptMediaRange) return reader;
      return {
        ...reader,
        readRange(rangeStart: number, rangeEnd: number) {
          return (async function* () {
            const corrupted = Buffer.from(archive.subarray(rangeStart, rangeEnd));
            corrupted[1] = corrupted[1] === 0x41 ? 0x42 : 0x41;
            yield corrupted;
          })();
        },
      };
    },
  } as unknown as HouseholdTransferStore;
  const app = Fastify({ logger: false });

  registerHouseholdTransferRoutes(app, {
    db: {} as Database,
    recheckAccess: async (_request, tx) => {
      assert.equal(tx, undefined);
      if (revoked) throw Object.assign(new Error("Revoked"), { statusCode: 401 });
    },
    accessFor: () => requestAccess,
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

    revoked = true;
    const denied = await app.inject({
      method: "GET",
      url: `/household/transfer/imports/import-session/pending-media/${operationId}?start=${start}&end=${end}&sizeBytes=${media.length}&sha256=${sha256}`,
    });
    assert.equal(denied.statusCode, 401);
    assert.deepEqual(denied.json().message, "Revoked");
    revoked = false;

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

    requestAccess = { ...access, memberId: "member:another-transfer-route-test" };
    const wrongMember = await app.inject({
      method: "GET",
      url: `/household/transfer/imports/import-session/pending-media/${operationId}?start=${start}&end=${end}&sizeBytes=${media.length}&sha256=${sha256}`,
    });
    assert.equal(wrongMember.statusCode, 400);

    requestAccess = access;
    corruptMediaRange = true;
    await assert.rejects(
      () => app.inject({
        method: "GET",
        url: `/household/transfer/imports/import-session/pending-media/${operationId}?start=${start}&end=${end}&sizeBytes=${media.length}&sha256=${sha256}`,
      }),
      (error: unknown) => {
        assert.equal((error as NodeJS.ErrnoException).code, "LIGHT_ECONNRESET");
        return true;
      },
    );
  } finally {
    await app.close();
  }
});

test("transfer routes return 413 for JSON budget overflow before creating exports or importing rows", async () => {
  const archive = Buffer.from(JSON.stringify({
    metadata: Array.from({ length: 150_001 }, () => null),
  }));
  const openedImports: Array<{ householdId: string; sessionId: string }> = [];
  let createdExports = 0;
  let databaseTransactions = 0;
  const transferStore = {
    async finalizeExportInput(inputScope: string, sessionId: string, _householdId: string, buildArchive: (input: HouseholdTransferImportReader) => Promise<unknown>) {
      openedImports.push({ householdId: inputScope, sessionId });
      await buildArchive(createReader(archive));
      createdExports += 1;
      throw new Error("An oversized export must not be published");
    },
    async openImport(householdId: string, sessionId: string) {
      openedImports.push({ householdId, sessionId });
      return createReader(archive);
    },
  } as unknown as HouseholdTransferStore;
  const app = Fastify({ logger: false });

  registerHouseholdTransferRoutes(app, {
    db: {
      async transaction() {
        databaseTransactions += 1;
        throw new Error("An oversized import must not reach the database");
      },
    } as unknown as Database,
    recheckAccess: async () => assert.fail("Unexpected import transaction"),
    accessFor: () => access,
    apiError: (statusCode, message) => Object.assign(new Error(message), { statusCode }),
    receiptMediaStore: {} as ReceiptMediaStore,
    transferStore,
  });

  try {
    const exportResponse = await app.inject({
      method: "POST",
      url: "/household/transfer/export-inputs/export-session/finalize",
    });
    assert.equal(exportResponse.statusCode, 413, exportResponse.body);

    const importResponse = await app.inject({
      method: "POST",
      url: "/household/transfer/imports/import-session/finalize",
    });
    assert.equal(importResponse.statusCode, 413, importResponse.body);

    const pendingMediaResponse = await app.inject({
      method: "GET",
      url: `/household/transfer/imports/import-session/pending-media/operation?start=0&end=1&sizeBytes=1&sha256=${"0".repeat(64)}`,
    });
    assert.equal(pendingMediaResponse.statusCode, 413, pendingMediaResponse.body);

    assert.deepEqual(openedImports, [
      { householdId: 'export-input:["household:transfer-route-test","member:transfer-route-test"]', sessionId: "export-session" },
      { householdId: access.householdId, sessionId: "import-session" },
      { householdId: access.householdId, sessionId: "import-session" },
    ]);
    assert.equal(createdExports, 0);
    assert.equal(databaseTransactions, 0);
  } finally {
    await app.close();
  }
});
