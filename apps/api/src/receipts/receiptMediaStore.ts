import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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
  read(storageKey: string, expectedSha256: string): Promise<Buffer>;
  readStream(storageKey: string, expectedSha256: string, expectedSizeBytes: number): AsyncIterable<Buffer>;
}

function storagePath(root: string, storageKey: string): string {
  requireReceiptMediaStorageKey(storageKey);
  return resolve(root, storageKey);
}

async function hasExpectedContents(path: string, expectedSha256: string): Promise<boolean> {
  try {
    return receiptMediaSha256(await readFile(path)) === expectedSha256;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function createLocalReceiptMediaStore(
  root = process.env.GROCERIES_RECEIPT_MEDIA_DIR ?? defaultReceiptMediaRoot,
): ReceiptMediaStore {
  return {
    async persist(buffer, expectedSha256) {
      const actualSha256 = receiptMediaSha256(buffer);
      if (actualSha256 !== expectedSha256) {
        throw new Error("Receipt media hash did not match the accepted source hash");
      }

      const storageKey = receiptMediaStorageKey(expectedSha256);
      const path = storagePath(root, storageKey);
      await mkdir(dirname(path), { recursive: true });

      // Write and sync a temporary file before linking it into the content-addressed
      // namespace. A process interruption cannot leave a partial canonical object.
      const temporaryPath = join(dirname(path), `.receipt-${randomUUID()}.tmp`);
      try {
        const file = await open(temporaryPath, "wx", 0o600);
        try {
          await file.writeFile(buffer);
          await file.sync();
        } finally {
          await file.close();
        }

        try {
          await link(temporaryPath, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          if (!(await hasExpectedContents(path, expectedSha256))) {
            await unlink(path).catch((unlinkError) => {
              if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
            });
            try {
              await link(temporaryPath, path);
            } catch (retryError) {
              if ((retryError as NodeJS.ErrnoException).code !== "EEXIST") throw retryError;
              if (!(await hasExpectedContents(path, expectedSha256))) {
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
      return { storageKey, sizeBytes: buffer.length };
    },

    async read(storageKey, expectedSha256) {
      const path = storagePath(root, storageKey);
      const buffer = await readFile(path);
      verifyReceiptMedia(buffer, expectedSha256);
      return buffer;
    },

    async *readStream(storageKey, expectedSha256, expectedSizeBytes) {
      const path = storagePath(root, storageKey);
      yield* verifyReceiptMediaStream(createReadStream(path), expectedSha256, expectedSizeBytes);
    },
  };
}
