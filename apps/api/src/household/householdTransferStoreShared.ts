import { createHash } from "node:crypto";

export const HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES = 512 * 1024;
export const HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
export const HOUSEHOLD_TRANSFER_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export const SESSION_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export type HouseholdTransferDirection = "export" | "import";

export interface HouseholdTransferSessionMetadata {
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

export interface HouseholdTransferImportReader {
  sizeBytes: number;
  // Chunks are untrusted until iteration finishes successfully and verifies the archive digest.
  chunks: AsyncIterable<Buffer>;
  // Reread a byte range of the staged archive. Consumers must first verify the
  // complete archive, and verify any reread content against its accepted digest.
  readRange(start: number, end: number): AsyncIterable<Buffer>;
}

export class HouseholdTransferSessionNotFoundError extends Error {}
export class HouseholdTransferSessionValidationError extends Error {}
export class HouseholdTransferSessionConflictError extends Error {}
export class HouseholdTransferArchiveTooLargeError extends Error {}

export interface HouseholdTransferStore {
  createExport(householdId: string, archive: Buffer | AsyncIterable<Buffer>): Promise<HouseholdTransferSessionDescriptor>;
  finalizeExportInput(
    inputScope: string,
    sessionId: string,
    householdId: string,
    buildArchive: (input: HouseholdTransferImportReader) => Promise<Buffer | AsyncIterable<Buffer>>,
  ): Promise<HouseholdTransferSessionDescriptor>;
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
  openImport(householdId: string, sessionId: string): Promise<HouseholdTransferImportReader>;
  readCompleteImport(householdId: string, sessionId: string): Promise<Buffer>;
}

export interface HouseholdTransferStoreOptions {
  now?: () => Date;
  ttlMs?: number;
}

export function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function chunkCount(sizeBytes: number): number {
  return Math.ceil(sizeBytes / HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES);
}

export function descriptor(metadata: HouseholdTransferSessionMetadata): HouseholdTransferSessionDescriptor {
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

export function validateArchiveIdentity(sizeBytes: number, digest: string): void {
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

export function validateSessionId(sessionId: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new HouseholdTransferSessionNotFoundError("Transfer session was not found");
}

function validateChunkIndex(metadata: HouseholdTransferSessionMetadata, index: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index >= metadata.chunkCount) {
    throw new HouseholdTransferSessionValidationError("Transfer chunk index is out of range");
  }
}

export function expectedChunkSize(metadata: HouseholdTransferSessionMetadata, index: number): number {
  validateChunkIndex(metadata, index);
  if (index < metadata.chunkCount - 1) return metadata.chunkSizeBytes;
  return metadata.sizeBytes - metadata.chunkSizeBytes * (metadata.chunkCount - 1);
}

export function createImportReader(
  metadata: HouseholdTransferSessionMetadata,
  status: HouseholdTransferImportStatus,
  readChunk: (index: number) => Promise<Buffer>,
): HouseholdTransferImportReader {
  if (!status.complete) {
    throw new HouseholdTransferSessionConflictError(
      `Transfer archive is incomplete; missing chunks: ${status.missingChunkIndexes.join(",")}`,
    );
  }
  async function* chunks(): AsyncGenerator<Buffer> {
    const hash = createHash("sha256");
    let sizeBytes = 0;
    for (let index = 0; index < metadata.chunkCount; index += 1) {
      const chunk = await readChunk(index);
      if (chunk.length !== expectedChunkSize(metadata, index)) {
        throw new HouseholdTransferSessionValidationError(`Transfer chunk ${index} has an invalid staged size`);
      }
      hash.update(chunk);
      sizeBytes += chunk.length;
      yield chunk;
    }
    if (sizeBytes !== metadata.sizeBytes || hash.digest("hex") !== metadata.sha256) {
      throw new HouseholdTransferSessionValidationError("Transfer archive SHA-256 does not match the staged chunks");
    }
  }
  async function* readRange(start: number, end: number): AsyncGenerator<Buffer> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > metadata.sizeBytes) {
      throw new HouseholdTransferSessionValidationError("Transfer archive byte range is invalid");
    }
    for (let offset = start; offset < end;) {
      const index = Math.floor(offset / metadata.chunkSizeBytes);
      const chunk = await readChunk(index);
      if (chunk.length !== expectedChunkSize(metadata, index)) {
        throw new HouseholdTransferSessionValidationError(`Transfer chunk ${index} has an invalid staged size`);
      }
      const within = offset % metadata.chunkSizeBytes;
      const length = Math.min(end - offset, chunk.length - within);
      yield chunk.subarray(within, within + length);
      offset += length;
    }
  }
  return { sizeBytes: metadata.sizeBytes, chunks: chunks(), readRange };
}

export async function collectImport(reader: HouseholdTransferImportReader): Promise<Buffer> {
  const archive = Buffer.allocUnsafe(reader.sizeBytes);
  let offset = 0;
  for await (const chunk of reader.chunks) {
    if (chunk.length > archive.length - offset) {
      throw new HouseholdTransferSessionValidationError("Transfer archive exceeds its declared size");
    }
    chunk.copy(archive, offset);
    offset += chunk.length;
  }
  if (offset !== archive.length) {
    throw new HouseholdTransferSessionValidationError("Transfer archive does not match its declared size");
  }
  return archive;
}

export function parseMetadata(input: string): HouseholdTransferSessionMetadata {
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

export function createTransferMetadata(
  sessionId: string,
  direction: HouseholdTransferDirection,
  householdId: string,
  sizeBytes: number,
  digest: string,
  createdAt: Date,
  ttlMs: number,
): HouseholdTransferSessionMetadata {
  validateArchiveIdentity(sizeBytes, digest);
  return {
    sessionId, direction, householdId, sizeBytes, sha256: digest,
    chunkSizeBytes: HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES,
    chunkCount: chunkCount(sizeBytes),
    createdAt: createdAt.toISOString(),
    expiresAt: new Date(createdAt.getTime() + ttlMs).toISOString(),
  };
}

export function describeImport(
  metadata: HouseholdTransferSessionMetadata,
  received: number[],
): HouseholdTransferImportStatus {
  const receivedSet = new Set(received);
  const missing = Array.from({ length: metadata.chunkCount }, (_, index) => index).filter((index) => !receivedSet.has(index));
  return {
    ...descriptor(metadata),
    receivedChunkIndexes: received,
    missingChunkIndexes: missing,
    complete: missing.length === 0,
  };
}
