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

async function collectReceiptMediaBytes(input: Uint8Array | ReadableStream<Uint8Array>): Promise<Buffer> {
  if (input instanceof Uint8Array) return Buffer.from(input);
  const reader = input.getReader();
  const chunks: Buffer[] = [];
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(Buffer.from(result.value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(expectedSizeBytes: number) {
    let sizeBytes = 0;
    super({
      transform(chunk, controller) {
        sizeBytes += chunk.byteLength;
        if (sizeBytes > expectedSizeBytes) throw new Error("FixedLengthStream received too many bytes");
        controller.enqueue(chunk);
      },
      flush() {
        if (sizeBytes !== expectedSizeBytes) throw new Error("FixedLengthStream received too few bytes");
      },
    });
  }
}

function installFixedLengthStream(): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "FixedLengthStream");
  Object.defineProperty(globalThis, "FixedLengthStream", {
    configurable: true,
    writable: true,
    value: TestFixedLengthStream,
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, "FixedLengthStream", previous);
    else Reflect.deleteProperty(globalThis, "FixedLengthStream");
  };
}

function memoryObjectStore(objects = new Map<string, Buffer>()): ReceiptMediaObjectStore {
  return {
    async put(storageKey, bytes) {
      objects.set(storageKey, await collectReceiptMediaBytes(bytes));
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

test("local receipt media stream stops reading after its signal aborts", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "groceries-receipt-media-abort-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.alloc(256 * 1024, 0x4d);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const store = createLocalReceiptMediaStore(root);
  const { storageKey } = await store.persist(bytes, digest);
  const controller = new AbortController();
  const reason = new Error("local media read cancelled");
  const iterator = store.readStream(storageKey, digest, bytes.length, controller.signal)[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).done, false);
  controller.abort(reason);
  await assert.rejects(iterator.next(), (error: unknown) =>
    error instanceof Error && error.name === "AbortError");
});

test("object media cancellation abandons a pending lookup and closes the late body", async () => {
  let releaseLookup!: (body: { body: ReadableStream<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer> }) => void;
  let lookupStarted!: () => void;
  const started = new Promise<void>((resolve) => { lookupStarted = resolve; });
  const lookup = new Promise<{ body: ReadableStream<Uint8Array>; arrayBuffer(): Promise<ArrayBuffer> }>((resolve) => {
    releaseLookup = resolve;
  });
  let cancelled!: () => void;
  const closed = new Promise<void>((resolve) => { cancelled = resolve; });
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled(); } });
  const store = createObjectReceiptMediaStore({
    async put() {},
    get() { lookupStarted(); return lookup; },
  });
  const controller = new AbortController();
  const reason = new Error("object lookup cancelled");
  const digest = "a".repeat(64);
  const pending = store.readStream(`sha256/aa/${digest}`, digest, 1, controller.signal)[Symbol.asyncIterator]().next();
  await started;
  controller.abort(reason);
  await assert.rejects(pending, (error: unknown) => error === reason);
  releaseLookup({ body, async arrayBuffer() { return new ArrayBuffer(0); } });
  await closed;
});

test("object media abort cancels a reader blocked on the next chunk", async () => {
  let blocked!: () => void;
  const readBlocked = new Promise<void>((resolve) => { blocked = resolve; });
  let cancelled = 0;
  const bytes = Buffer.alloc(128 * 1024, 0x56);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes.subarray(0, 64 * 1024)); },
    pull() { blocked(); },
    cancel() { cancelled += 1; },
  });
  const store = createObjectReceiptMediaStore({
    async put() {},
    async get() { return { body, async arrayBuffer() { return new ArrayBuffer(0); } }; },
  });
  const controller = new AbortController();
  const reason = new Error("object reader cancelled");
  const iterator = store.readStream(`sha256/${digest.slice(0, 2)}/${digest}`, digest, bytes.length, controller.signal)[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).done, false);
  const pending = iterator.next();
  await readBlocked;
  controller.abort(reason);
  await assert.rejects(pending, (error: unknown) => error === reason);
  assert.equal(cancelled, 1);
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

test("object receipt media persistence uses a fixed-length stream and verifies the complete payload", async () => {
  const restoreFixedLengthStream = installFixedLengthStream();
  try {
    const objects = new Map<string, Buffer>();
    const store = createObjectReceiptMediaStore(memoryObjectStore(objects));
    const bytes = Buffer.alloc(160 * 1024 + 19, 0x5a);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    async function* chunks() {
      yield bytes.subarray(0, 17);
      yield bytes.subarray(17, 64 * 1024 + 5);
      yield bytes.subarray(64 * 1024 + 5);
    }

    const persisted = await store.persistStream!(chunks(), sha256, bytes.length);

    assert.equal(persisted.sizeBytes, bytes.length);
    assert.deepEqual(objects.get(persisted.storageKey), bytes);
  } finally {
    restoreFixedLengthStream();
  }
});

test("object receipt media persistence cancels its source when the fixed-length destination rejects", { timeout: 2_000 }, async () => {
  const restoreFixedLengthStream = installFixedLengthStream();
  let sourceCancelled = false;
  try {
    const bytes = Buffer.alloc(128 * 1024, 0x4b);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    async function* chunks() {
      try {
        yield bytes.subarray(0, 64 * 1024);
        yield bytes.subarray(64 * 1024);
      } finally {
        sourceCancelled = true;
      }
    }
    const store = createObjectReceiptMediaStore({
      async put(_storageKey, body) {
        if (!(body instanceof ReadableStream)) throw new Error("Expected a streaming object body");
        const reader = body.getReader();
        try {
          assert.equal((await reader.read()).done, false);
          throw new Error("R2 destination rejected the upload");
        } finally {
          reader.releaseLock();
        }
      },
      async get() {
        return null;
      },
    });

    await assert.rejects(
      store.persistStream!(chunks(), sha256, bytes.length),
      /R2 destination rejected the upload/,
    );
    assert.equal(sourceCancelled, true);
  } finally {
    restoreFixedLengthStream();
  }
});

test("object receipt media persistence rejects incomplete and hash-mismatched fixed-length uploads", async () => {
  const restoreFixedLengthStream = installFixedLengthStream();
  try {
    const objects = new Map<string, Buffer>();
    const store = createObjectReceiptMediaStore(memoryObjectStore(objects));
    const bytes = Buffer.from("receipt media must be complete before R2 publication");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    async function* chunks() {
      yield bytes;
    }

    await assert.rejects(
      store.persistStream!(chunks(), sha256, bytes.length + 1),
      /size did not match expected size/i,
    );
    await assert.rejects(
      store.persistStream!(chunks(), "0".repeat(64), bytes.length),
      /failed hash verification/i,
    );
    await assert.rejects(
      store.persistStream!(chunks(), sha256, bytes.length - 1),
      /size did not match expected size/i,
    );
    assert.equal(objects.size, 0);
  } finally {
    restoreFixedLengthStream();
  }
});

test("object receipt media streaming reads the R2 body without calling arrayBuffer", async () => {
  const objects = new Map<string, Buffer>();
  const bytes = Buffer.from("streamed object media crosses one and two byte boundaries");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const storageKey = `sha256/${sha256.slice(0, 2)}/${sha256}`;
  objects.set(storageKey, bytes);
  const store = createObjectReceiptMediaStore({
    async put(key, value) {
      objects.set(key, await collectReceiptMediaBytes(value));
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
