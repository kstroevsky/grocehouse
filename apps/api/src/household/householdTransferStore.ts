import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createImportReader, createTransferMetadata, describeImport, descriptor, expectedChunkSize,
  HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES, HOUSEHOLD_TRANSFER_SESSION_TTL_MS,
  HouseholdTransferArchiveTooLargeError, HouseholdTransferSessionConflictError,
  HouseholdTransferSessionNotFoundError, HouseholdTransferSessionValidationError,
  parseMetadata, SESSION_ID_PATTERN, sha256, validateArchiveIdentity, validateSessionId,
  type HouseholdTransferDirection, type HouseholdTransferImportStatus,
  type HouseholdTransferSessionMetadata, type HouseholdTransferStore, type HouseholdTransferStoreOptions,
} from "./householdTransferStoreShared.js";
export {
  HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES,
  HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES,
  HOUSEHOLD_TRANSFER_SESSION_TTL_MS,
  HouseholdTransferArchiveTooLargeError,
  HouseholdTransferSessionConflictError,
  HouseholdTransferSessionNotFoundError,
  HouseholdTransferSessionValidationError,
  type HouseholdTransferChunkDescriptor,
  type HouseholdTransferImportStatus,
  type HouseholdTransferSessionDescriptor,
  type HouseholdTransferStore,
} from "./householdTransferStoreShared.js";

const here = dirname(fileURLToPath(import.meta.url));
const defaultTransferRoot = resolve(here, "../../work/household-transfer");

export function createLocalHouseholdTransferStore(
  root = process.env.GROCERIES_HOUSEHOLD_TRANSFER_DIR ?? defaultTransferRoot,
  options: HouseholdTransferStoreOptions = {},
): HouseholdTransferStore {
  const now = options.now ?? (() => new Date());
  const ttlMs = options.ttlMs ?? HOUSEHOLD_TRANSFER_SESSION_TTL_MS;

  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error("Household transfer session TTL must be a positive safe integer");
  }

  const sessionPath = (sessionId: string) => join(root, sessionId);
  const metadataPath = (sessionId: string) => join(sessionPath(sessionId), "session.json");
  const exportArchivePath = (sessionId: string) => join(sessionPath(sessionId), "archive.json");
  const importChunkPath = (sessionId: string, index: number) => join(sessionPath(sessionId), "chunks", `${index}.part`);

  async function cleanupExpiredSessions(): Promise<void> {
    await mkdir(root, { recursive: true });
    const currentTime = now().getTime();
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(root, entry.name);
      if (entry.name.startsWith(".creating-")) {
        const info = await stat(path).catch(() => undefined);
        if (info && currentTime - info.mtimeMs > ttlMs) await rm(path, { recursive: true, force: true });
        continue;
      }
      if (!SESSION_ID_PATTERN.test(entry.name)) continue;
      try {
        const metadata = parseMetadata(await readFile(join(path, "session.json"), "utf8"));
        if (Date.parse(metadata.expiresAt) <= currentTime) await rm(path, { recursive: true, force: true });
      } catch {
        await rm(path, { recursive: true, force: true });
      }
    }
  }

  async function loadSession(
    householdId: string,
    sessionId: string,
    direction: HouseholdTransferDirection,
  ): Promise<HouseholdTransferSessionMetadata> {
    validateSessionId(sessionId);
    await cleanupExpiredSessions();
    let metadata: HouseholdTransferSessionMetadata;
    try {
      metadata = parseMetadata(await readFile(metadataPath(sessionId), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new HouseholdTransferSessionNotFoundError("Transfer session was not found");
      }
      throw error;
    }
    if (metadata.householdId !== householdId || metadata.direction !== direction) {
      throw new HouseholdTransferSessionNotFoundError("Transfer session was not found");
    }
    return metadata;
  }

  async function createSession(
    direction: HouseholdTransferDirection,
    householdId: string,
    writeContents: (path: string) => Promise<{ sizeBytes: number; sha256: string }>,
    signal?: AbortSignal,
  ): Promise<HouseholdTransferSessionMetadata> {
    signal?.throwIfAborted();
    await cleanupExpiredSessions();
    signal?.throwIfAborted();
    const sessionId = randomUUID();
    const temporaryPath = join(root, `.creating-${sessionId}-${randomUUID()}`);
    await mkdir(temporaryPath, { recursive: false, mode: 0o700 });
    let published = false;
    try {
      const { sizeBytes, sha256: digest } = await writeContents(temporaryPath);
      signal?.throwIfAborted();
      const metadata = createTransferMetadata(sessionId, direction, householdId, sizeBytes, digest, now(), ttlMs);
      await writeFile(join(temporaryPath, "session.json"), JSON.stringify(metadata), { flag: "wx", mode: 0o600 });
      signal?.throwIfAborted();
      await rename(temporaryPath, sessionPath(sessionId));
      published = true;
      signal?.throwIfAborted();
      return metadata;
    } catch (error) {
      try {
        await rm(published ? sessionPath(sessionId) : temporaryPath, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Household transfer session creation and cleanup failed");
      }
      throw error;
    }
  }

  async function receivedChunkIndexes(metadata: HouseholdTransferSessionMetadata): Promise<number[]> {
    const chunksDir = join(sessionPath(metadata.sessionId), "chunks");
    const names = await readdir(chunksDir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
      throw error;
    });
    return names
      .map((name) => /^(\d+)\.part$/.exec(name))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]))
      .filter((index) => Number.isSafeInteger(index) && index >= 0 && index < metadata.chunkCount)
      .sort((left, right) => left - right);
  }

  async function importStatusFor(metadata: HouseholdTransferSessionMetadata): Promise<HouseholdTransferImportStatus> {
    return describeImport(metadata, await receivedChunkIndexes(metadata));
  }

  async function openImport(householdId: string, sessionId: string) {
    const metadata = await loadSession(householdId, sessionId, "import");
    const status = await importStatusFor(metadata);
    return createImportReader(metadata, status, (index, signal) => signal
      ? readFile(importChunkPath(sessionId, index), { signal })
      : readFile(importChunkPath(sessionId, index)));
  }

  const store: HouseholdTransferStore = {
    async createExport(householdId, archive, signal) {
      signal?.throwIfAborted();
      const metadata = await createSession("export", householdId, async (path) => {
        signal?.throwIfAborted();
        const file = await open(join(path, "archive.json"), "wx", 0o600);
        const hash = createHash("sha256");
        let sizeBytes = 0;
        let writeFailed = false;
        let writeFailure: unknown;
        try {
          for await (const buffer of Buffer.isBuffer(archive) ? [archive] : archive) {
            signal?.throwIfAborted();
            sizeBytes += buffer.length;
            if (sizeBytes > HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES) {
              throw new HouseholdTransferArchiveTooLargeError(
                `Transfer archive exceeds the ${HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES} byte staging limit`,
              );
            }
            await file.writeFile(buffer);
            signal?.throwIfAborted();
            hash.update(buffer);
          }
          signal?.throwIfAborted();
          await file.sync();
          signal?.throwIfAborted();
        } catch (error) {
          writeFailed = true;
          writeFailure = error;
          throw error;
        } finally {
          try {
            await file.close();
          } catch (closeError) {
            if (writeFailed) {
              throw new AggregateError([writeFailure, closeError], "Household transfer archive write and close failed");
            }
            throw closeError;
          }
        }
        return { sizeBytes, sha256: hash.digest("hex") };
      }, signal);
      return descriptor(metadata);
    },

    async finalizeExportInput(inputScope, sessionId, householdId, buildArchive) {
      await loadSession(inputScope, sessionId, "import");
      const resultPath = join(sessionPath(sessionId), "finalized-export");
      async function existingResult() {
        let file;
        try {
          file = await open(resultPath, "r");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
        try {
          const bytes = Buffer.alloc(37);
          const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
          const exportId = bytes.subarray(0, bytesRead).toString("utf8");
          if (bytesRead !== 36 || !SESSION_ID_PATTERN.test(exportId)) {
            throw new HouseholdTransferSessionValidationError("Transfer export result is invalid");
          }
          return await store.exportStatus(householdId, exportId);
        } finally {
          await file.close();
        }
      }
      const existing = await existingResult();
      if (existing) return existing;
      const exported = await store.createExport(householdId, await buildArchive(await openImport(inputScope, sessionId)));
      await loadSession(inputScope, sessionId, "import");
      const temporaryPath = `${resultPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporaryPath, exported.sessionId, { flag: "wx", mode: 0o600 });
        try {
          await link(temporaryPath, resultPath);
          return exported;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const winner = await existingResult();
          if (!winner) throw new HouseholdTransferSessionConflictError("Transfer export result was not found");
          return winner;
        }
      } finally {
        await unlink(temporaryPath).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
    },

    async createImport(householdId, input) {
      validateArchiveIdentity(input.sizeBytes, input.sha256);
      const metadata = await createSession("import", householdId, async (path) => {
        await mkdir(join(path, "chunks"), { mode: 0o700 });
        return input;
      });
      return importStatusFor(metadata);
    },

    async exportStatus(householdId, sessionId) {
      return descriptor(await loadSession(householdId, sessionId, "export"));
    },

    async importStatus(householdId, sessionId) {
      return importStatusFor(await loadSession(householdId, sessionId, "import"));
    },

    async readExportChunk(householdId, sessionId, index) {
      const metadata = await loadSession(householdId, sessionId, "export");
      const sizeBytes = expectedChunkSize(metadata, index);
      const buffer = Buffer.allocUnsafe(sizeBytes);
      const file = await open(exportArchivePath(sessionId), "r");
      try {
        let bytesRead = 0;
        while (bytesRead < sizeBytes) {
          const result = await file.read(
            buffer,
            bytesRead,
            sizeBytes - bytesRead,
            index * metadata.chunkSizeBytes + bytesRead,
          );
          if (result.bytesRead === 0) {
            throw new HouseholdTransferSessionValidationError("Staged export archive is incomplete");
          }
          bytesRead += result.bytesRead;
        }
      } finally {
        await file.close();
      }
      return { descriptor: { index, sizeBytes, sha256: sha256(buffer) }, buffer };
    },

    async writeImportChunk(householdId, sessionId, index, buffer) {
      const metadata = await loadSession(householdId, sessionId, "import");
      const requiredSize = expectedChunkSize(metadata, index);
      if (buffer.length !== requiredSize) {
        throw new HouseholdTransferSessionValidationError(
          `Transfer chunk ${index} must contain exactly ${requiredSize} bytes`,
        );
      }
      const targetPath = importChunkPath(sessionId, index);
      const temporaryPath = `${targetPath}.${randomUUID()}.tmp`;
      const file = await open(temporaryPath, "wx", 0o600);
      try {
        await file.writeFile(buffer);
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        try {
          await link(temporaryPath, targetPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const existing = await readFile(targetPath);
          if (!existing.equals(buffer)) {
            throw new HouseholdTransferSessionConflictError(`Transfer chunk ${index} was already uploaded with different bytes`);
          }
        }
      } finally {
        await unlink(temporaryPath).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
      return { index, sizeBytes: buffer.length, sha256: sha256(buffer) };
    },

    openImport,
  };
  return store;
}
