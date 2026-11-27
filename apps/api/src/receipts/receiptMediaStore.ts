import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const defaultReceiptMediaRoot = resolve(here, "../../work/receipt-media");

export interface PersistedReceiptMedia {
  storageKey: string;
  sizeBytes: number;
}

export interface ReceiptMediaStore {
  persist(buffer: Buffer, expectedSha256: string): Promise<PersistedReceiptMedia>;
  read(storageKey: string, expectedSha256: string): Promise<Buffer>;
}

export interface ReceiptMediaObjectBody {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ReceiptMediaObjectStore {
  put(storageKey: string, bytes: Uint8Array): Promise<unknown>;
  get(storageKey: string): Promise<ReceiptMediaObjectBody | null>;
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function storageKeyFor(hash: string): string {
  return `sha256/${hash.slice(0, 2)}/${hash}`;
}

function requireStorageKey(storageKey: string): void {
  if (!/^sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/.test(storageKey)) {
    throw new Error("Receipt media storage key is invalid");
  }
}

function storagePath(root: string, storageKey: string): string {
  requireStorageKey(storageKey);
  return resolve(root, storageKey);
}

function verifyMedia(buffer: Buffer, expectedSha256: string): void {
  if (sha256(buffer) !== expectedSha256) {
    throw new Error("Persisted receipt media failed hash verification");
  }
}

async function hasExpectedContents(path: string, expectedSha256: string): Promise<boolean> {
  try {
    return sha256(await readFile(path)) === expectedSha256;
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
      const actualSha256 = sha256(buffer);
      if (actualSha256 !== expectedSha256) {
        throw new Error("Receipt media hash did not match the accepted source hash");
      }

      const storageKey = storageKeyFor(expectedSha256);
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
      verifyMedia(buffer, expectedSha256);
      return buffer;
    },
  };
}

export function createObjectReceiptMediaStore(objectStore: ReceiptMediaObjectStore): ReceiptMediaStore {
  return {
    async persist(buffer, expectedSha256) {
      const actualSha256 = sha256(buffer);
      if (actualSha256 !== expectedSha256) {
        throw new Error("Receipt media hash did not match the accepted source hash");
      }

      const storageKey = storageKeyFor(expectedSha256);
      await objectStore.put(storageKey, buffer);
      return { storageKey, sizeBytes: buffer.length };
    },

    async read(storageKey, expectedSha256) {
      requireStorageKey(storageKey);
      const object = await objectStore.get(storageKey);
      if (!object) {
        const error = new Error("Persisted receipt media was not found") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      const buffer = Buffer.from(await object.arrayBuffer());
      verifyMedia(buffer, expectedSha256);
      return buffer;
    },
  };
}
