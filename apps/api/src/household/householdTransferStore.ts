import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const defaultTransferRoot = resolve(here, "../../work/household-transfer");

export const HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES = 512 * 1024;
export const HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
export const HOUSEHOLD_TRANSFER_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const SESSION_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type HouseholdTransferDirection = "export" | "import";

interface HouseholdTransferSessionMetadata {
  sessionId: string;
  direction: HouseholdTransferDirection;
  householdId: string;
  sizeBytes: number;
  sha256: string;
  chunkSizeBytes: number;
  chunkCount: number;
  createdAt: string;
  expiresAt: string;
}

export interface HouseholdTransferSessionDescriptor {
  sessionId: string;
  direction: HouseholdTransferDirection;
  sizeBytes: number;
  sha256: string;
  chunkSizeBytes: number;
  chunkCount: number;
  expiresAt: string;
}

export interface HouseholdTransferImportStatus extends HouseholdTransferSessionDescriptor {
  receivedChunkIndexes: number[];
  missingChunkIndexes: number[];
  complete: boolean;
}

export interface HouseholdTransferChunkDescriptor {
  index: number;
  sizeBytes: number;
  sha256: string;
}

export class HouseholdTransferSessionNotFoundError extends Error {}
export class HouseholdTransferSessionValidationError extends Error {}
export class HouseholdTransferSessionConflictError extends Error {}
export class HouseholdTransferArchiveTooLargeError extends Error {}

export interface HouseholdTransferStore {
  createExport(householdId: string, archive: Buffer | AsyncIterable<Buffer>): Promise<HouseholdTransferSessionDescriptor>;
  createImport(householdId: string, input: { sizeBytes: number; sha256: string }): Promise<HouseholdTransferImportStatus>;
  exportStatus(householdId: string, sessionId: string): Promise<HouseholdTransferSessionDescriptor>;
  importStatus(householdId: string, sessionId: string): Promise<HouseholdTransferImportStatus>;
  readExportChunk(
    householdId: string,
    sessionId: string,
    index: number,
  ): Promise<{ descriptor: HouseholdTransferChunkDescriptor; buffer: Buffer }>;
  writeImportChunk(
    householdId: string,
    sessionId: string,
    index: number,
    buffer: Buffer,
  ): Promise<HouseholdTransferChunkDescriptor>;
  readCompleteImport(householdId: string, sessionId: string): Promise<Buffer>;
}

interface HouseholdTransferStoreOptions {
  now?: () => Date;
  ttlMs?: number;
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function chunkCount(sizeBytes: number): number {
  return Math.ceil(sizeBytes / HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES);
}

function descriptor(metadata: HouseholdTransferSessionMetadata): HouseholdTransferSessionDescriptor {
  return {
    sessionId: metadata.sessionId,
    direction: metadata.direction,
    sizeBytes: metadata.sizeBytes,
    sha256: metadata.sha256,
    chunkSizeBytes: metadata.chunkSizeBytes,
    chunkCount: metadata.chunkCount,
    expiresAt: metadata.expiresAt,
  };
}

function validateArchiveIdentity(sizeBytes: number, digest: string): void {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new HouseholdTransferSessionValidationError("Transfer archive size must be a positive safe integer");
  }
  if (sizeBytes > HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES) {
    throw new HouseholdTransferArchiveTooLargeError(
      `Transfer archive exceeds the ${HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES} byte staging limit`,
    );
  }
  if (!/^[a-f0-9]{64}$/.test(digest)) {
    throw new HouseholdTransferSessionValidationError("Transfer archive SHA-256 must be a lowercase digest");
  }
}

function validateSessionId(sessionId: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new HouseholdTransferSessionNotFoundError("Transfer session was not found");
}

function validateChunkIndex(metadata: HouseholdTransferSessionMetadata, index: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index >= metadata.chunkCount) {
    throw new HouseholdTransferSessionValidationError("Transfer chunk index is out of range");
  }
}

function expectedChunkSize(metadata: HouseholdTransferSessionMetadata, index: number): number {
  validateChunkIndex(metadata, index);
  if (index < metadata.chunkCount - 1) return metadata.chunkSizeBytes;
  return metadata.sizeBytes - metadata.chunkSizeBytes * (metadata.chunkCount - 1);
}

function parseMetadata(input: string): HouseholdTransferSessionMetadata {
  const value = JSON.parse(input) as Partial<HouseholdTransferSessionMetadata>;
  if (
    typeof value.sessionId !== "string" ||
    !SESSION_ID_PATTERN.test(value.sessionId) ||
    (value.direction !== "export" && value.direction !== "import") ||
    typeof value.householdId !== "string" ||
    !value.householdId ||
    typeof value.sizeBytes !== "number" ||
    typeof value.sha256 !== "string" ||
    value.chunkSizeBytes !== HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES ||
    typeof value.chunkCount !== "number" ||
    typeof value.createdAt !== "string" ||
    typeof value.expiresAt !== "string"
  ) {
    throw new HouseholdTransferSessionValidationError("Transfer session metadata is invalid");
  }
  validateArchiveIdentity(value.sizeBytes, value.sha256);
  if (value.chunkCount !== chunkCount(value.sizeBytes)) {
    throw new HouseholdTransferSessionValidationError("Transfer session chunk count is invalid");
  }
  if (Number.isNaN(Date.parse(value.createdAt)) || Number.isNaN(Date.parse(value.expiresAt))) {
    throw new HouseholdTransferSessionValidationError("Transfer session timestamps are invalid");
  }
  return value as HouseholdTransferSessionMetadata;
}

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
  ): Promise<HouseholdTransferSessionMetadata> {
    await cleanupExpiredSessions();
    const sessionId = randomUUID();
    const temporaryPath = join(root, `.creating-${sessionId}-${randomUUID()}`);
    await mkdir(temporaryPath, { recursive: false, mode: 0o700 });
    try {
      const { sizeBytes, sha256: digest } = await writeContents(temporaryPath);
      validateArchiveIdentity(sizeBytes, digest);
      const createdAt = now();
      const metadata: HouseholdTransferSessionMetadata = {
        sessionId,
        direction,
        householdId,
        sizeBytes,
        sha256: digest,
        chunkSizeBytes: HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES,
        chunkCount: chunkCount(sizeBytes),
        createdAt: createdAt.toISOString(),
        expiresAt: new Date(createdAt.getTime() + ttlMs).toISOString(),
      };
      await writeFile(join(temporaryPath, "session.json"), JSON.stringify(metadata), { flag: "wx", mode: 0o600 });
      await rename(temporaryPath, sessionPath(sessionId));
      return metadata;
    } catch (error) {
      await rm(temporaryPath, { recursive: true, force: true });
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
    const received = await receivedChunkIndexes(metadata);
    const receivedSet = new Set(received);
    const missing = Array.from({ length: metadata.chunkCount }, (_, index) => index).filter((index) => !receivedSet.has(index));
    return {
      ...descriptor(metadata),
      receivedChunkIndexes: received,
      missingChunkIndexes: missing,
      complete: missing.length === 0,
    };
  }

  return {
    async createExport(householdId, archive) {
      const metadata = await createSession("export", householdId, async (path) => {
        const file = await open(join(path, "archive.json"), "wx", 0o600);
        const hash = createHash("sha256");
        let sizeBytes = 0;
        try {
          for await (const buffer of Buffer.isBuffer(archive) ? [archive] : archive) {
            sizeBytes += buffer.length;
            if (sizeBytes > HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES) {
              throw new HouseholdTransferArchiveTooLargeError(
                `Transfer archive exceeds the ${HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES} byte staging limit`,
              );
            }
            await file.writeFile(buffer);
            hash.update(buffer);
          }
          await file.sync();
        } finally {
          await file.close();
        }
        return { sizeBytes, sha256: hash.digest("hex") };
      });
      return descriptor(metadata);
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

    async readCompleteImport(householdId, sessionId) {
      const metadata = await loadSession(householdId, sessionId, "import");
      const status = await importStatusFor(metadata);
      if (!status.complete) {
        throw new HouseholdTransferSessionConflictError(
          `Transfer archive is incomplete; missing chunks: ${status.missingChunkIndexes.join(",")}`,
        );
      }
      const archive = Buffer.allocUnsafe(metadata.sizeBytes);
      const hash = createHash("sha256");
      let offset = 0;
      for (let index = 0; index < metadata.chunkCount; index += 1) {
        const chunk = await readFile(importChunkPath(sessionId, index));
        const requiredSize = expectedChunkSize(metadata, index);
        if (chunk.length !== requiredSize) {
          throw new HouseholdTransferSessionValidationError(`Transfer chunk ${index} has an invalid staged size`);
        }
        chunk.copy(archive, offset);
        hash.update(chunk);
        offset += chunk.length;
      }
      if (offset !== metadata.sizeBytes || hash.digest("hex") !== metadata.sha256) {
        throw new HouseholdTransferSessionValidationError("Transfer archive SHA-256 does not match the staged chunks");
      }
      return archive;
    },
  };
}
