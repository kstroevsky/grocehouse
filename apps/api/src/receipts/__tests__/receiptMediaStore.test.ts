import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createLocalReceiptMediaStore,
} from "../receiptMediaStore.js";
import {
  createObjectReceiptMediaStore,
  type ReceiptMediaObjectStore,
} from "../receiptObjectMediaStore.js";

function memoryObjectStore(objects = new Map<string, Buffer>()): ReceiptMediaObjectStore {
  return {
    async put(storageKey, bytes) {
      objects.set(storageKey, Buffer.from(bytes));
    },
    async get(storageKey) {
      const bytes = objects.get(storageKey);
      if (!bytes) return null;
      return {
        body: new ReadableStream({
          start(controller) {
            let offset = 0;
            while (offset < bytes.length) {
              const length = Math.min((offset % 5) + 1, bytes.length - offset);
              controller.enqueue(bytes.subarray(offset, offset + length));
              offset += length;
            }
            controller.close();
          },
        }),
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        },
      };
    },
  };
}

test("concurrent receipt media persistence publishes one complete content-addressed file", async () => {
  const root = await mkdtemp(join(tmpdir(), "groceries-receipt-media-store-test-"));
  const bytes = Buffer.from("complete receipt media payload");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const firstStore = createLocalReceiptMediaStore(root);
  const secondStore = createLocalReceiptMediaStore(root);

  try {
    const [first, second] = await Promise.all([
      firstStore.persist(bytes, sha256),
      secondStore.persist(bytes, sha256),
    ]);
    assert.deepEqual(first, second);

    assert.deepEqual(await firstStore.read(first.storageKey, sha256), bytes);
    assert.deepEqual(await readdir(join(root, "sha256", sha256.slice(0, 2))), [sha256]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local receipt media streams verify the exact byte count and digest", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "groceries-receipt-media-stream-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from("receipt media split across arbitrary filesystem chunks");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const store = createLocalReceiptMediaStore(root);
  const persisted = await store.persist(bytes, sha256);

  const chunks: Buffer[] = [];
  for await (const chunk of store.readStream(persisted.storageKey, sha256, bytes.length)) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);

  await assert.rejects(async () => {
    for await (const chunk of store.readStream(persisted.storageKey, sha256, bytes.length + 1)) void chunk;
  }, /size did not match/i);
});

test("receipt media persistence repairs a corrupt object at its expected hash path", async () => {
  const root = await mkdtemp(join(tmpdir(), "groceries-receipt-media-store-test-"));
  const bytes = Buffer.from("verified receipt media payload");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const directory = join(root, "sha256", sha256.slice(0, 2));
  const path = join(directory, sha256);
  const store = createLocalReceiptMediaStore(root);

  try {
    await mkdir(directory, { recursive: true });
    await writeFile(path, Buffer.from("interrupted partial write"));

    const persisted = await store.persist(bytes, sha256);
    assert.equal(persisted.storageKey, `sha256/${sha256.slice(0, 2)}/${sha256}`);
    assert.deepEqual(await store.read(persisted.storageKey, sha256), bytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("object receipt media storage persists and reads verified content-addressed bytes", async () => {
  const objects = new Map<string, Buffer>();
  const store = createObjectReceiptMediaStore(memoryObjectStore(objects));
  const bytes = Buffer.from("durable object receipt media");
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  const persisted = await store.persist(bytes, sha256);

  assert.deepEqual(persisted, {
    storageKey: `sha256/${sha256.slice(0, 2)}/${sha256}`,
    sizeBytes: bytes.length,
  });
  assert.deepEqual(objects.get(persisted.storageKey), bytes);
  assert.deepEqual(await store.read(persisted.storageKey, sha256), bytes);
});

test("object receipt media streaming reads the R2 body without calling arrayBuffer", async () => {
  const objects = new Map<string, Buffer>();
  const bytes = Buffer.from("streamed object media crosses one and two byte boundaries");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const storageKey = `sha256/${sha256.slice(0, 2)}/${sha256}`;
  objects.set(storageKey, bytes);
  const store = createObjectReceiptMediaStore({
    async put(key, value) {
      objects.set(key, Buffer.from(value));
    },
    async get(key) {
      const value = objects.get(key);
      if (!value) return null;
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(value.subarray(0, 1));
            controller.enqueue(value.subarray(1, 3));
            controller.enqueue(value.subarray(3));
            controller.close();
          },
        }),
        async arrayBuffer() {
          throw new Error("streaming read must not materialize the R2 object");
        },
      };
    },
  });

  const chunks: Buffer[] = [];
  for await (const chunk of store.readStream(storageKey, sha256, bytes.length)) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);
});

test("object receipt media streaming bounds yielded chunks and verifies the final digest", async () => {
  const bytes = Buffer.alloc(160 * 1024 + 7, 0x5a);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const storageKey = `sha256/${sha256.slice(0, 2)}/${sha256}`;
  const store = createObjectReceiptMediaStore({
    async put() {},
    async get() {
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        async arrayBuffer() {
          throw new Error("streaming read must not materialize the R2 object");
        },
      };
    },
  });

  const chunks: Buffer[] = [];
  for await (const chunk of store.readStream(storageKey, sha256, bytes.length)) chunks.push(chunk);
  assert.ok(chunks.every((chunk) => chunk.length <= 64 * 1024));
  assert.deepEqual(Buffer.concat(chunks), bytes);

  await assert.rejects(async () => {
    for await (const chunk of store.readStream(storageKey, "0".repeat(64), bytes.length)) void chunk;
  }, /failed hash verification/i);
});

test("object receipt media streaming cancels its R2 body when the consumer stops early", async () => {
  const bytes = Buffer.from("a receipt image that is not fully consumed");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const storageKey = `sha256/${sha256.slice(0, 2)}/${sha256}`;
  let cancelled = false;
  const store = createObjectReceiptMediaStore({
    async put() {},
    async get() {
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 5));
          },
          cancel() {
            cancelled = true;
          },
        }),
        async arrayBuffer() {
          throw new Error("streaming read must not materialize the R2 object");
        },
      };
    },
  });

  const iterator = store.readStream(storageKey, sha256, bytes.length)[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).done, false);
  await iterator.return?.();
  assert.equal(cancelled, true);
});

test("object receipt media storage rejects missing and corrupted retained bytes", async () => {
  const objects = new Map<string, Buffer>();
  const store = createObjectReceiptMediaStore(memoryObjectStore(objects));
  const bytes = Buffer.from("expected durable media");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const storageKey = `sha256/${sha256.slice(0, 2)}/${sha256}`;

  await assert.rejects(
    store.read(storageKey, sha256),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );

  objects.set(storageKey, Buffer.from("corrupt durable media"));
  await assert.rejects(store.read(storageKey, sha256), /failed hash verification/i);
});
