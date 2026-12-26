// Isolated workerd/R2 emulator rehearsal. Uses Wrangler's own runtime and bundler.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const api = fileURLToPath(new URL("../apps/api/", import.meta.url));
const requireApi = createRequire(join(api, "package.json"));
const requireWrangler = createRequire(requireApi.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = requireWrangler("miniflare");
const { build } = requireWrangler("esbuild");
const { outputFiles } = await build({
  stdin: {
    contents: `
      import { createHash } from 'node:crypto';
      import { createR2HouseholdTransferStore } from './src/household/householdTransferR2Store.ts';
      import { HouseholdTransferSessionConflictError } from './src/household/householdTransferStoreShared.ts';
      import { readHouseholdTransferJson, streamStagedRetainedMedia } from './src/household/householdTransferImportJson.ts';
      import { createObjectReceiptMediaStore } from './src/receipts/receiptObjectMediaStore.ts';
      import { receiptMediaStorageKey } from './src/receipts/receiptMediaIntegrity.ts';
      export default { async fetch(request, env) {
        const store = createR2HouseholdTransferStore(env.TRANSFER);
        const body = await request.json();
        const owner = body.owner ?? 'household:rehearsal';
        try {
          switch (body.action) {
            case 'export': return Response.json(await store.createExport(owner, (async function* () {
              for (const fragment of body.fragments) yield Buffer.from(fragment, 'base64');
            })()));
            case 'exportStatus': return Response.json(await store.exportStatus(owner, body.id));
            case 'read': return Response.json((await store.readExportChunk(owner, body.id, body.index)).buffer.toString('base64'));
            case 'import': return Response.json(await store.createImport(owner, body.identity));
            case 'write': return Response.json(await store.writeImportChunk(owner, body.id, body.index, Buffer.from(body.bytes, 'base64')));
            case 'status': return Response.json(await store.importStatus(owner, body.id));
            case 'finalize': {
              const archive = await store.openImport(owner, body.id);
              const hash = createHash('sha256');
              let sizeBytes = 0;
              // The reader verifies the staged digest only when exhausted.
              for await (const chunk of archive.chunks) {
                hash.update(chunk);
                sizeBytes += chunk.length;
              }
              return Response.json({ sizeBytes, sha256: hash.digest('hex') });
            }
            case 'persistMedia': {
              const archive = await store.openImport(owner, body.id);
              const backup = await readHouseholdTransferJson(archive);
              const payload = backup.media.objects[0].bytesBase64;
              const mediaStore = createObjectReceiptMediaStore(env.MEDIA);
              return Response.json(await mediaStore.persistStream(
                streamStagedRetainedMedia(archive, payload), body.sha256, body.sizeBytes));
            }
            case 'media': {
              const media = await env.MEDIA.get(receiptMediaStorageKey(body.sha256));
              return Response.json(media ? Buffer.from(await media.arrayBuffer()).toString('base64') : null);
            }
          }
        } catch (error) {
          return Response.json({ error: error.message }, { status: error instanceof HouseholdTransferSessionConflictError ? 409 : 400 });
        }
      } };`,
    resolveDir: api,
    sourcefile: "transfer-r2-rehearsal.ts",
    loader: "ts",
  },
  bundle: true,
  write: false,
  platform: "neutral",
  format: "esm",
  external: ["node:crypto"],
});
const persist = await mkdtemp(join(tmpdir(), "grocehouse-r2-rehearsal-"));
const createRuntime = () => new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: outputFiles[0].text,
  // Installed workerd supports compatibility dates through 2026-11-17.
  compatibilityDate: "2026-11-17",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: { TRANSFER: "isolated-transfer-rehearsal", MEDIA: "isolated-media-rehearsal" },
  resourcePersistencePath: persist,
}));
let runtime = createRuntime();
async function call(body, status = 200) {
  const response = await runtime.dispatchFetch("http://localhost/transfer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}
const base64 = (bytes) => bytes.toString("base64");
const first = Buffer.alloc(512 * 1024, 0xab);
const other = Buffer.alloc(first.length, 0xcd);
const tail = Buffer.from("ä 🧀");
const archive = Buffer.concat([first, tail]);
const identity = { sizeBytes: archive.length, sha256: createHash("sha256").update(archive).digest("hex") };
try {
  const exported = await call({ action: "export", fragments: [base64(first.subarray(0, 3)), base64(first.subarray(3)), base64(tail)] });
  assert.equal(exported.sha256, identity.sha256);
  assert.equal(exported.sizeBytes, identity.sizeBytes);
  const imported = await call({ action: "import", identity });
  await call({ action: "write", id: imported.sessionId, index: 1, bytes: base64(tail) });
  await runtime.dispose();
  runtime = createRuntime();
  assert.deepEqual(await call({ action: "exportStatus", id: exported.sessionId }), exported);
  assert.deepEqual(await call({ action: "status", id: imported.sessionId }), { ...imported, receivedChunkIndexes: [1], missingChunkIndexes: [0] });
  assert.equal(await call({ action: "read", id: exported.sessionId, index: 0 }), base64(first));
  assert.equal(await call({ action: "read", id: exported.sessionId, index: 1 }), base64(tail));
  await call({ action: "exportStatus", id: exported.sessionId, owner: "household:other" }, 400);
  const attempts = await Promise.all([first, other].map(async (bytes) => {
    const response = await runtime.dispatchFetch("http://localhost/transfer", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "write", id: imported.sessionId, index: 0, bytes: base64(bytes) }),
    });
    await response.arrayBuffer();
    return response.status;
  }));
  assert.deepEqual(attempts.slice().sort(), [200, 409]);
  const winner = attempts[0] === 200 ? first : other;
  await call({ action: "write", id: imported.sessionId, index: 0, bytes: base64(winner) });
  const status = await call({ action: "status", id: imported.sessionId });
  assert.equal(status.complete, true);
  if (winner.equals(first)) assert.deepEqual(await call({ action: "finalize", id: imported.sessionId }), identity);
  else assert.match((await call({ action: "finalize", id: imported.sessionId }, 400)).error, /SHA-256/);
  const exact = await call({ action: "import", identity });
  await call({ action: "write", id: exact.sessionId, index: 0, bytes: base64(first) });
  await call({ action: "write", id: exact.sessionId, index: 1, bytes: base64(tail) });
  assert.deepEqual(await call({ action: "finalize", id: exact.sessionId }), identity);
  // Exercise a bad digest even when the valid chunk won the race.
  const corrupt = await call({ action: "import", identity });
  await call({ action: "write", id: corrupt.sessionId, index: 0, bytes: base64(other) });
  await call({ action: "write", id: corrupt.sessionId, index: 1, bytes: base64(tail) });
  assert.match((await call({ action: "finalize", id: corrupt.sessionId }, 400)).error, /SHA-256/);
  const mediaBytes = Buffer.alloc(512 * 1024 + 17, 0x7d);
  const mediaSha256 = createHash("sha256").update(mediaBytes).digest("hex");
  const mediaArchive = Buffer.from(JSON.stringify({ media: { objects: [{ bytesBase64: base64(mediaBytes) }] } }));
  const mediaImport = await call({ action: "import", identity: {
    sizeBytes: mediaArchive.length,
    sha256: createHash("sha256").update(mediaArchive).digest("hex"),
  } });
  for (let offset = 0, index = 0; offset < mediaArchive.length; offset += 512 * 1024, index++) {
    await call({ action: "write", id: mediaImport.sessionId, index, bytes: base64(mediaArchive.subarray(offset, offset + 512 * 1024)) });
  }
  const persistMedia = { action: "persistMedia", id: mediaImport.sessionId, sha256: mediaSha256, sizeBytes: mediaBytes.length };
  const wrongHash = "0".repeat(64);
  await call({ ...persistMedia, sha256: wrongHash }, 400);
  assert.equal(await call({ action: "media", sha256: wrongHash }), null);
  await call({ ...persistMedia, sizeBytes: mediaBytes.length - 1 }, 400);
  await call({ ...persistMedia, sizeBytes: mediaBytes.length + 1 }, 400);
  assert.equal(await call({ action: "media", sha256: mediaSha256 }), null);
  await call(persistMedia);
  assert.equal(await call({ action: "media", sha256: mediaSha256 }), base64(mediaBytes));
  await call(persistMedia);
  assert.equal(await call({ action: "media", sha256: mediaSha256 }), base64(mediaBytes));
  console.log("PASS workerd receipt media: verified staged streaming, wrong hash and size rejection, exact retry");
  console.log("PASS workerd R2: restart, exact archive bytes, tenant isolation, conditional first-writer wins, replay and digest validation");
} finally {
  await runtime.dispose();
  await rm(persist, { recursive: true, force: true });
}
