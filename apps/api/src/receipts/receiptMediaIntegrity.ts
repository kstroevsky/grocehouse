import { createHash } from "node:crypto";

export function receiptMediaSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function receiptMediaStorageKey(hash: string): string {
  return `sha256/${hash.slice(0, 2)}/${hash}`;
}

export function requireReceiptMediaStorageKey(storageKey: string): void {
  if (!/^sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/.test(storageKey)) {
    throw new Error("Receipt media storage key is invalid");
  }
}

export function verifyReceiptMedia(bytes: Uint8Array, expectedSha256: string): void {
  if (receiptMediaSha256(bytes) !== expectedSha256) {
    throw new Error("Persisted receipt media failed hash verification");
  }
}
