import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  receiptMediaSha256,
  receiptMediaStorageKey,
  requireReceiptMediaStorageKey,
  verifyReceiptMedia,
  verifyReceiptMediaStream,
} from "./receiptMediaIntegrity.js";

const here = dirname(fileURLToPath(import.meta.url));
const defaultReceiptMediaRoot = resolve(here, "../../work/receipt-media");

export interface PersistedReceiptMedia {
  storageKey: string;
  sizeBytes: number;
}

export interface ReceiptMediaStore {
  persist(buffer: Buffer, expectedSha256: string): Promise<PersistedReceiptMedia>;
  persistStream?(
    chunks: AsyncIterable<Uint8Array>,
    expectedSha256: string,
    expectedSizeBytes: number,
  ): Promise<PersistedReceiptMedia>;
  read(storageKey: string, expectedSha256: string): Promise<Buffer>;
  readStream(
    storageKey: string,
    expectedSha256: string,
    expectedSizeBytes: number,
    signal?: AbortSignal,
  ): AsyncIterable<Buffer>;
}

function storagePath(root: string, storageKey: string): string {
  requireReceiptMediaStorageKey(storageKey);
  return resolve(root, storageKey);
}

async function hasExpectedContents(path: string, expectedSha256: string, expectedSizeBytes: number): Promise<boolean> {
  try {
    const hash = createHash("sha256");
    let sizeBytes = 0;
    for await (const chunk of createReadStream(path)) {
      sizeBytes += chunk.length;
      if (sizeBytes > expectedSizeBytes) return false;
      hash.update(chunk);
    }
    return sizeBytes === expectedSizeBytes && hash.digest("hex") === expectedSha256;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function createLocalReceiptMediaStore(
  root = process.env.GROCERIES_RECEIPT_MEDIA_DIR ?? defaultReceiptMediaRoot,
): ReceiptMediaStore {
  async function persistStream(
    chunks: AsyncIterable<Uint8Array>,
    expectedSha256: string,
    expectedSizeBytes: number,
  ): Promise<PersistedReceiptMedia> {
      if (!Number.isSafeInteger(expectedSizeBytes) || expectedSizeBytes <= 0) {
        throw new Error("Expected receipt media size is invalid");
      }
      const storageKey = receiptMediaStorageKey(expectedSha256);
      const path = storagePath(root, storageKey);
      await mkdir(dirname(path), { recursive: true });

      // Verify while writing a temporary file, then publish it atomically under
      // its content-addressed key only after the complete stream has passed.
      const temporaryPath = join(dirname(path), `.receipt-${randomUUID()}.tmp`);
      try {
        await pipeline(
          Readable.from(verifyReceiptMediaStream(chunks, expectedSha256, expectedSizeBytes)),
          createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }),
        );
        const file = await open(temporaryPath, "r+");
        try {
          await file.sync();
        } finally {
          await file.close();
        }

        try {
          await link(temporaryPath, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          if (!(await hasExpectedContents(path, expectedSha256, expectedSizeBytes))) {
            await unlink(path).catch((unlinkError) => {
              if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
            });
            try {
              await link(temporaryPath, path);
            } catch (retryError) {
              if ((retryError as NodeJS.ErrnoException).code !== "EEXIST") throw retryError;
              if (!(await hasExpectedContents(path, expectedSha256, expectedSizeBytes))) {
                throw new Error("Persisted receipt media failed hash verification");
              }
            }
          }
        }
      } finally {
        await unlink(temporaryPath).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
      return { storageKey, sizeBytes: expectedSizeBytes };
  }

  return {
    async persist(buffer, expectedSha256) {
      async function* chunks() {
        yield buffer;
      }
      return persistStream(chunks(), expectedSha256, buffer.length);
    },

    persistStream,

    async read(storageKey, expectedSha256) {
      const path = storagePath(root, storageKey);
      const buffer = await readFile(path);
      verifyReceiptMedia(buffer, expectedSha256);
      return buffer;
    },

    async *readStream(storageKey, expectedSha256, expectedSizeBytes, signal) {
      signal?.throwIfAborted();
      const path = storagePath(root, storageKey);
      yield* verifyReceiptMediaStream(
        createReadStream(path, signal ? { signal } : undefined),
        expectedSha256,
        expectedSizeBytes,
      );
    },
  };
}
