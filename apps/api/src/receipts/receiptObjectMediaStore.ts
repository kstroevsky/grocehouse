import type { ReceiptMediaStore } from "./receiptMediaStore.js";
import {
  receiptMediaSha256,
  receiptMediaStorageKey,
  requireReceiptMediaStorageKey,
  verifyReceiptMedia,
} from "./receiptMediaIntegrity.js";

export interface ReceiptMediaObjectBody {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ReceiptMediaObjectStore {
  put(storageKey: string, bytes: Uint8Array): Promise<unknown>;
  get(storageKey: string): Promise<ReceiptMediaObjectBody | null>;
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
  };
}
