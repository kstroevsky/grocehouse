import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  HOUSEHOLD_TRANSFER_FORMAT_VERSION,
  householdTransferPendingMediaDescriptors,
} from "../householdTransferBackup.js";
import {
  HOUSEHOLD_TRANSFER_MAX_JSON_NODES,
  HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES,
  HouseholdTransferJsonBudget,
  readHouseholdTransferJson,
  StagedRetainedMediaPayload,
  streamStagedRetainedMedia,
} from "../householdTransferImportJson.js";
import type { HouseholdTransferImportReader } from "../householdTransferStoreShared.js";

const memberId = "member:transfer";
const operationId = "receipt-transfer-0001";

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function createReader(archive: Buffer, chunkSize = 17): HouseholdTransferImportReader {
  async function* readRange(start: number, end: number): AsyncGenerator<Buffer> {
    for (let offset = start; offset < end;) {
      const next = Math.min(offset + chunkSize, end);
      yield archive.subarray(offset, next);
      offset = next;
    }
  }

  return {
    sizeBytes: archive.length,
    chunks: readRange(0, archive.length),
    readRange,
  };
}

function pendingMediaDescriptors(payload: StagedRetainedMediaPayload, sizeBytes: number, digest: string) {
  const backup = {
    formatVersion: HOUSEHOLD_TRANSFER_FORMAT_VERSION,
    pendingState: { memberId },
    pendingMedia: {
      objects: [{
        operationId,
        kind: "receipt_draft_create",
        sha256: digest,
        sizeBytes,
        bytesBase64: payload,
      }],
    },
  } as unknown as Parameters<typeof householdTransferPendingMediaDescriptors>[0];

  return householdTransferPendingMediaDescriptors(backup, memberId);
}

test("staged media ranges identify raw base64 bytes and survive arbitrary archive chunk boundaries", async () => {
  const media = Buffer.alloc(65_539, 0x7f);
  const encoded = media.toString("base64");
  const digest = sha256(media);
  const archive = Buffer.from(JSON.stringify({
    metadata: { label: "München 🥨" },
    pendingMedia: {
      objects: [{ operationId, kind: "receipt_draft_create", sha256: digest, sizeBytes: media.length, bytesBase64: encoded }],
    },
  }));
  const reader = createReader(archive, 37);
  const parsed = await readHouseholdTransferJson(reader) as {
    pendingMedia: { objects: Array<{ bytesBase64: StagedRetainedMediaPayload }> };
  };
  const payload = parsed.pendingMedia.objects[0]!.bytesBase64;
  const descriptor = pendingMediaDescriptors(payload, media.length, digest)[0]!;

  assert.equal(archive[payload.start], 0x22);
  assert.equal(archive[payload.end - 1], 0x22);
  assert.deepEqual(descriptor.archiveRange, { start: payload.start + 1, end: payload.end - 1 });
  assert.equal(archive.subarray(descriptor.archiveRange.start, descriptor.archiveRange.end).toString("ascii"), encoded);

  const restored: Buffer[] = [];
  for await (const chunk of streamStagedRetainedMedia(reader, payload)) restored.push(chunk);
  assert.deepEqual(Buffer.concat(restored), media);
});

test("staged media reread withholds the final bytes when the digest changes", async () => {
  const media = Buffer.alloc(65_539, 0x7f);
  const encoded = Buffer.from(JSON.stringify(media.toString("base64")));
  const payload = new StagedRetainedMediaPayload(0, encoded.length, media.length, sha256(media));
  const changed = Buffer.from(encoded);
  changed[1] = changed[1] === 0x41 ? 0x42 : 0x41;
  let deliveredBytes = 0;

  await assert.rejects(async () => {
    for await (const chunk of streamStagedRetainedMedia(createReader(changed, 37), payload)) {
      deliveredBytes += chunk.length;
    }
  }, /reread media does not match its accepted bytes/);
  assert.ok(deliveredBytes > 0);
  assert.ok(deliveredBytes < media.length);
});

test("pending media descriptors reject JSON-escaped base64 that cannot be read as a raw archive range", async () => {
  const media = Buffer.from([1, 2, 3]);
  const digest = sha256(media);
  const archive = Buffer.from(
    `{"pendingMedia":{"objects":[{"operationId":"${operationId}","kind":"receipt_draft_create","sha256":"${digest}","sizeBytes":3,"bytesBase64":"A\\u0051ID"}]}}`,
  );
  const parsed = await readHouseholdTransferJson(createReader(archive)) as {
    pendingMedia: { objects: Array<{ bytesBase64: StagedRetainedMediaPayload }> };
  };

  assert.throws(
    () => pendingMediaDescriptors(parsed.pendingMedia.objects[0]!.bytesBase64, media.length, digest),
    /canonical raw base64 range/,
  );
});

test("staged media parsing rejects empty and truncated base64 payloads", async () => {
  await assert.rejects(
    readHouseholdTransferJson(createReader(Buffer.from('{"media":{"objects":[{"bytesBase64":""}]}}'))),
    /non-empty base64/,
  );
  await assert.rejects(
    readHouseholdTransferJson(createReader(Buffer.from('{"media":{"objects":[{"bytesBase64":"AQI"}]}}'))),
    /non-empty base64/,
  );
});

test("staged media parsing rejects malformed and non-canonical base64 payloads", async () => {
  for (const encoded of ["A!ID", "AQ==AAAA", "AQI_", "A==="]) {
    await assert.rejects(
      readHouseholdTransferJson(createReader(Buffer.from(
        `{"media":{"objects":[{"bytesBase64":"${encoded}"}]}}`,
      ), 3)),
    );
  }
});

test("import JSON parser rejects malformed syntax, duplicate keys and trailing data", async () => {
  const invalidArchives = [
    Buffer.from('{"name":'),
    Buffer.from('{"name":1,}'),
    Buffer.from('{"name":1,"name":2}'),
    Buffer.from('{"name":1,"\\u006eame":2}'),
    Buffer.from('"value" "trailing"'),
    Buffer.from('{"name":"\\u12xz"}'),
    Buffer.from([0x22, 0xc3, 0x28, 0x22]),
  ];

  for (const archive of invalidArchives) {
    await assert.rejects(readHouseholdTransferJson(createReader(archive, 2)));
  }
});

test("import JSON parser preserves escaped Unicode in object keys and values", async () => {
  const archive = Buffer.from('{"\\u006e\\u0061\\u006d\\u0065":"M\\u00fcnchen \\ud83e\\udd68"}');
  const parsed = await readHouseholdTransferJson(createReader(archive, 3));

  assert.deepEqual(parsed, { name: "München 🥨" });
});

test("import JSON parser bounds materialized metadata while allowing larger staged media", async () => {
  const exactlyAtByteLimit = Buffer.from(JSON.stringify(
    "x".repeat(HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES / 2),
  ));
  const parsedAtByteLimit = await readHouseholdTransferJson(createReader(exactlyAtByteLimit, 512 * 1024));
  assert.doesNotThrow(() => new HouseholdTransferJsonBudget().accountValue(parsedAtByteLimit));

  const oversizedMetadata = Buffer.from(JSON.stringify({
    value: "x".repeat(Math.floor(HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES / 2) + 1),
  }));
  await assert.rejects(
    readHouseholdTransferJson(createReader(oversizedMetadata, 512 * 1024)),
    /materialized JSON data exceeds/,
  );

  const exactKeyLength = (HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES - "null".length) / 2;
  const exactlyAtKeyLimit = Buffer.from(`{"${"k".repeat(exactKeyLength)}":null}`);
  const parsedAtKeyLimit = await readHouseholdTransferJson(createReader(exactlyAtKeyLimit, 512 * 1024));
  assert.doesNotThrow(() => new HouseholdTransferJsonBudget().accountValue(parsedAtKeyLimit));

  const oversizedKey = Buffer.from(`{"${"k".repeat(exactKeyLength + 1)}":null}`);
  await assert.rejects(
    readHouseholdTransferJson(createReader(oversizedKey, 512 * 1024)),
    /materialized JSON data exceeds/,
  );

  const exactlyAtNodeLimit = Buffer.from(JSON.stringify(
    Array.from({ length: HOUSEHOLD_TRANSFER_MAX_JSON_NODES - 1 }, () => null),
  ));
  const parsedAtNodeLimit = await readHouseholdTransferJson(createReader(exactlyAtNodeLimit, 512 * 1024));
  assert.doesNotThrow(() => new HouseholdTransferJsonBudget().accountValue(parsedAtNodeLimit));

  const excessiveNodes = Buffer.from(JSON.stringify(
    Array.from({ length: HOUSEHOLD_TRANSFER_MAX_JSON_NODES }, () => null),
  ));
  await assert.rejects(
    readHouseholdTransferJson(createReader(excessiveNodes, 512 * 1024)),
    /JSON value and key count exceeds/,
  );

  const media = Buffer.alloc(Math.floor(HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES / 2) + 1, 0x7f);
  const digest = sha256(media);
  const archive = Buffer.from(JSON.stringify({
    pendingMedia: {
      objects: [{
        operationId,
        kind: "receipt_draft_create",
        sha256: digest,
        sizeBytes: media.length,
        bytesBase64: media.toString("base64"),
      }],
    },
  }));
  const parsed = await readHouseholdTransferJson(createReader(archive, 512 * 1024)) as {
    pendingMedia: { objects: Array<{ bytesBase64: StagedRetainedMediaPayload }> };
  };
  assert.equal(parsed.pendingMedia.objects[0]!.bytesBase64.sizeBytes, media.length);
  assert.equal(parsed.pendingMedia.objects[0]!.bytesBase64.sha256, digest);
});

test("import JSON parser accounts for numbers after JSON serialization normalization", async () => {
  const archive = Buffer.from(
    `{"text":"${"x".repeat(3_600_000)}","numbers":[${Array(149_000).fill("1e20").join(",")}]}`,
  );

  await assert.rejects(
    readHouseholdTransferJson(createReader(archive, 512 * 1024)),
    /materialized JSON data exceeds/,
  );
});

test("import JSON parser allows a shorter normalized number at the materialized JSON limit", async () => {
  const text = "x".repeat(4_194_293);
  const archive = Buffer.from(`{"text":"${text}","number":-0.0}`);

  const parsed = await readHouseholdTransferJson(createReader(archive, 512 * 1024)) as {
    text: string;
    number: number;
  };

  assert.equal(parsed.text.length, text.length);
  assert.ok(Object.is(parsed.number, -0));
});

test("import and shared transfer JSON budget accept depth 128 and reject depth 129", async () => {
  let accepted: unknown = null;
  for (let depth = 0; depth < 128; depth += 1) accepted = [accepted];
  assert.doesNotThrow(() => new HouseholdTransferJsonBudget().accountValue(accepted));
  await assert.doesNotReject(readHouseholdTransferJson(createReader(Buffer.from(JSON.stringify(accepted)))));

  let rejected: unknown = null;
  for (let depth = 0; depth < 129; depth += 1) rejected = [rejected];
  assert.throws(
    () => new HouseholdTransferJsonBudget().accountValue(rejected),
    /JSON nesting exceeds the supported depth/,
  );
  await assert.rejects(
    readHouseholdTransferJson(createReader(Buffer.from(JSON.stringify(rejected)))),
    /JSON nesting exceeds the supported depth/,
  );
});
