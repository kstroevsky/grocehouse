import { createHash } from "node:crypto";

const RECEIPT_MEDIA_STREAM_CHUNK_BYTES = 64 * 1024;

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

export async function* verifyReceiptMediaStream(
  chunks: AsyncIterable<Uint8Array>,
  expectedSha256: string,
  expectedSizeBytes: number,
): AsyncGenerator<Buffer> {
  if (!Number.isSafeInteger(expectedSizeBytes) || expectedSizeBytes < 0) {
    throw new Error("Expected receipt media size is invalid");
  }

  const hash = createHash("sha256");
  let sizeBytes = 0;
  let finalChunk: Buffer | undefined;
  for await (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length; offset += RECEIPT_MEDIA_STREAM_CHUNK_BYTES) {
      const bytes = Buffer.from(chunk.subarray(offset, offset + RECEIPT_MEDIA_STREAM_CHUNK_BYTES));
      sizeBytes += bytes.length;
      if (sizeBytes > expectedSizeBytes) {
        throw new Error("Persisted receipt media size did not match expected size");
      }
      hash.update(bytes);
      // A fixed-length object store may publish as soon as it receives its
      // declared byte count. Hold the final slice until the source and hash pass.
      if (sizeBytes === expectedSizeBytes) finalChunk = bytes;
      else yield bytes;
    }
  }

  if (sizeBytes !== expectedSizeBytes) {
    throw new Error("Persisted receipt media size did not match expected size");
  }
  if (hash.digest("hex") !== expectedSha256) {
    throw new Error("Persisted receipt media failed hash verification");
  }
  if (finalChunk) yield finalChunk;
}
