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
  put(storageKey: string, bytes: Uint8Array): Promise<unknown>;
  get(storageKey: string): Promise<ReceiptMediaObjectBody | null>;
}

async function* objectBodyChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let completed = false;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        completed = true;
        return;
      }
      yield result.value;
    }
  } finally {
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

    async *readStream(storageKey, expectedSha256, expectedSizeBytes) {
      requireReceiptMediaStorageKey(storageKey);
      const object = await objectStore.get(storageKey);
      if (!object) {
        const error = new Error("Persisted receipt media was not found") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      if (!object.body) {
        throw new Error("Persisted receipt media does not support streaming reads");
      }
      yield* verifyReceiptMediaStream(objectBodyChunks(object.body), expectedSha256, expectedSizeBytes);
    },
  };
}
