import type { ReceiptMediaStore } from "./receiptMediaStore.js";
import {
  receiptMediaSha256,
  receiptMediaStorageKey,
  requireReceiptMediaStorageKey,
  verifyReceiptMedia,
  verifyReceiptMediaStream,
} from "./receiptMediaIntegrity.js";

export interface ReceiptMediaObjectBody {
  arrayBuffer(): Promise<ArrayBuffer>;
  body?: ReadableStream<Uint8Array> | null;
}

export interface ReceiptMediaObjectStore {
  put(storageKey: string, bytes: Uint8Array | ReadableStream<Uint8Array>): Promise<unknown>;
  get(storageKey: string): Promise<ReceiptMediaObjectBody | null>;
}

function readableStreamFromAsyncIterable(chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = chunks[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

async function getReceiptMediaObject(
  objectStore: ReceiptMediaObjectStore,
  storageKey: string,
  signal?: AbortSignal,
): Promise<ReceiptMediaObjectBody | null> {
  if (!signal) return objectStore.get(storageKey);
  signal.throwIfAborted();

  // The object-store adapter has no abortable GET contract. Stop waiting for
  // the lookup and dispose of its body if it arrives after the consumer leaves.
  const pending = objectStore.get(storageKey);
  let removeAbortListener: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Receipt media lookup was aborted"));
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });

  let object: ReceiptMediaObjectBody | null | undefined;
  let received = false;
  try {
    object = await Promise.race([pending, aborted]);
    received = true;
    signal.throwIfAborted();
    return object;
  } catch (error) {
    if (signal.aborted) {
      if (received) {
        await object?.body?.cancel(signal.reason).catch(() => undefined);
      } else {
        void pending.then(
          (lateObject) => lateObject?.body?.cancel(signal.reason).catch(() => undefined),
          () => undefined,
        );
      }
      throw signal.reason ?? error;
    }
    throw error;
  } finally {
    removeAbortListener?.();
  }
}

async function* objectBodyChunks(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let completed = false;
  const abort = signal ? () => { void reader.cancel(signal.reason).catch(() => undefined); } : undefined;
  signal?.addEventListener("abort", abort!, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const result = await reader.read();
      signal?.throwIfAborted();
      if (result.done) {
        completed = true;
        return;
      }
      yield result.value;
    }
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createObjectReceiptMediaStore(objectStore: ReceiptMediaObjectStore): ReceiptMediaStore {
  return {
    async persist(buffer, expectedSha256) {
      const actualSha256 = receiptMediaSha256(buffer);
      if (actualSha256 !== expectedSha256) {
        throw new Error("Receipt media hash did not match the accepted source hash");
      }

      const storageKey = receiptMediaStorageKey(expectedSha256);
      await objectStore.put(storageKey, buffer);
      return { storageKey, sizeBytes: buffer.length };
    },

    async persistStream(chunks, expectedSha256, expectedSizeBytes) {
      if (!Number.isSafeInteger(expectedSizeBytes) || expectedSizeBytes <= 0) {
        throw new Error("Expected receipt media size is invalid");
      }
      const storageKey = receiptMediaStorageKey(expectedSha256);
      const verified = verifyReceiptMediaStream(chunks, expectedSha256, expectedSizeBytes);
      const source = readableStreamFromAsyncIterable(verified);
      // workerd's R2 binding requires a stream with a known length. Ordinary
      // Web Streams remain sufficient for Node-backed object store adapters.
      const FixedLengthStream = (globalThis as typeof globalThis & {
        FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
      }).FixedLengthStream;
      if (FixedLengthStream) {
        const fixed = new FixedLengthStream(expectedSizeBytes);
        const controller = new AbortController();
        const copy = source.pipeTo(fixed.writable, { signal: controller.signal });
        const persist = Promise.resolve().then(() => objectStore.put(storageKey, fixed.readable));
        try {
          await Promise.all([copy, persist]);
        } catch (error) {
          controller.abort(error);
          await Promise.allSettled([copy, persist]);
          throw error;
        }
      } else {
        await objectStore.put(storageKey, source);
      }
      return { storageKey, sizeBytes: expectedSizeBytes };
    },

    async read(storageKey, expectedSha256) {
      requireReceiptMediaStorageKey(storageKey);
      const object = await objectStore.get(storageKey);
      if (!object) {
        const error = new Error("Persisted receipt media was not found") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      const buffer = Buffer.from(await object.arrayBuffer());
      verifyReceiptMedia(buffer, expectedSha256);
      return buffer;
    },

    async *readStream(storageKey, expectedSha256, expectedSizeBytes, signal) {
      signal?.throwIfAborted();
      requireReceiptMediaStorageKey(storageKey);
      const object = await getReceiptMediaObject(objectStore, storageKey, signal);
      if (signal?.aborted) {
        await object?.body?.cancel(signal.reason).catch(() => undefined);
        signal.throwIfAborted();
      }
      if (!object) {
        const error = new Error("Persisted receipt media was not found") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      if (!object.body) {
        throw new Error("Persisted receipt media does not support streaming reads");
      }
      yield* verifyReceiptMediaStream(objectBodyChunks(object.body, signal), expectedSha256, expectedSizeBytes);
    },
  };
}
