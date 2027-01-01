import { manualReceiptRecoveryCommandSchema, nativeReceiptCommandSchema, receiptOriginalDigest } from "@groceries/contracts";
import { Directory, File, Paths } from "expo-file-system";
import { NativeModules } from "react-native";
import {
  ApiRequestError,
  createHouseholdTransferExport,
  createHouseholdTransferExportInput,
  createHouseholdTransferImport,
  fetchHouseholdTransferExportChunk,
  fetchHouseholdTransferExportInput,
  fetchHouseholdTransferImport,
  finalizeHouseholdTransferExportInput,
  finalizeHouseholdTransferImport,
  uploadHouseholdTransferExportInputChunk,
  uploadHouseholdTransferImportChunk,
  type HouseholdTransferPendingMediaKind,
  type HouseholdTransferPendingMediaDescriptor,
  type HouseholdTransferPendingOperation,
  type HouseholdTransferPendingState,
  type HouseholdTransferImportStatus,
  type HouseholdTransferSession,
} from "../api";
import { serializeOutboxPayload } from "../offline/outbox";
import {
  materializeTransferredReceiptSource,
  releaseReceiptSource,
} from "../receipts/intake/receiptSource";
import {
  materializeTransferredRecoveryPhotoSource,
  releaseRecoveryPhotoSource,
} from "../receipts/intake/recoveryMedia";
import { base64ToBytes, bytesToBase64, createSha256Digest, sha256Hex, transferredMediaId } from "./transferBytes";
import { activeMobileRequestIdentity, mobileRequestAccess, type MobileRequestIdentity } from "./requestIdentity";
import type { AccessContext } from "./accessContext";
import type { HouseholdTransferImportAttemptRecord } from "../localDb/householdTransferAttempts";

export interface HouseholdTransferExportResult {
  fileName: string;
  fileUri: string;
  sizeBytes: number;
  sha256: string;
}

export type HouseholdTransferImportAttempt = HouseholdTransferImportAttemptRecord;

interface HouseholdTransferExportRecovery {
  previousAttempt: HouseholdTransferImportAttemptRecord | null;
  onAttemptChange(attempt: HouseholdTransferImportAttemptRecord | null): Promise<void>;
}

export interface HouseholdTransferImportOutcome {
  legacyStocktakeEvidenceMissing?: true;
  insertedRecords: number;
  existingRecords: number;
}

interface HouseholdTransferFileWriterModule {
  writeChunk(uri: string, bytesBase64: string, append: boolean): Promise<void>;
  copyToFile?(sourceUri: string, destinationUri: string): Promise<void>;
}

function pickerWasCancelled(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === "The file picker was cancelled by the user" ||
    error.message === "File picking was cancelled by the user";
}

function transferFileName(): string {
  return `grocehouse-household-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
}

function transferImportDirectory(): Directory {
  return new Directory(Paths.document, "household-transfer-imports");
}

async function retainImportArchive(source: { uri: string; size: number }): Promise<File> {
  const directory = transferImportDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const retained = new File(
    directory,
    `import-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.json`,
  );
  try {
    if (source.uri.startsWith("content://")) {
      const contentUriWriter = NativeModules.HouseholdTransferFileWriter as HouseholdTransferFileWriterModule | undefined;
      if (!contentUriWriter?.copyToFile) {
        throw new Error("Android household transfer file reader is unavailable");
      }
      await contentUriWriter.copyToFile(source.uri, retained.uri);
    } else {
      new File(source.uri).copy(retained);
    }
    if (!retained.exists || retained.size !== source.size) {
      throw new Error("Transfer archive could not be retained for resume");
    }
    return retained;
  } catch (error) {
    if (retained.exists) retained.delete();
    throw error;
  }
}

function releaseImportArchive(uri: string): void {
  const directory = transferImportDirectory();
  if (!uri.startsWith(directory.uri)) return;
  try {
    const retained = new File(uri);
    if (retained.exists) retained.delete();
  } catch {
    // A completed import must stay completed even if local cleanup is deferred.
  }
}

function expectedChunkSize(sizeBytes: number, chunkSizeBytes: number, chunkCount: number, index: number): number {
  return index < chunkCount - 1 ? chunkSizeBytes : sizeBytes - chunkSizeBytes * (chunkCount - 1);
}

function readExactChunk(file: File, index: number, chunkSizeBytes: number, sizeBytes: number): Uint8Array {
  const handle = file.open();
  try {
    handle.offset = index * chunkSizeBytes;
    const length = Math.min(chunkSizeBytes, sizeBytes - index * chunkSizeBytes);
    const bytes = handle.readBytes(length);
    if (bytes.length !== length) throw new Error(`Transfer archive chunk ${index} is incomplete`);
    return bytes;
  } finally {
    handle.close();
  }
}

async function fileSha256(
  file: {
    size: number;
    open(): {
      offset: number | null;
      readBytes(length: number): Uint8Array<ArrayBuffer>;
      close(): void;
    };
  },
  chunkSizeBytes = 512 * 1024,
): Promise<string> {
  const digest = createSha256Digest();
  const handle = file.open();
  try {
    while ((handle.offset ?? 0) < file.size) {
      const remaining = file.size - (handle.offset ?? 0);
      const bytes = handle.readBytes(Math.min(chunkSizeBytes, remaining));
      if (bytes.length === 0) throw new Error("Transfer archive could not be read completely");
      digest.update(bytes);
    }
  } finally {
    handle.close();
  }
  return digest.hex();
}

function validateImportIdentity(
  status: HouseholdTransferImportStatus,
  attempt: Pick<HouseholdTransferImportAttempt, "sizeBytes" | "sha256">,
): void {
  if (status.sizeBytes !== attempt.sizeBytes || status.sha256 !== attempt.sha256) {
    throw new Error("Transfer session does not match the selected archive");
  }
}

function validateImportStatus(
  status: HouseholdTransferImportStatus,
  attempt: Pick<HouseholdTransferImportAttempt, "sizeBytes" | "sha256">,
): void {
  validateImportIdentity(status, attempt);
  if (status.direction !== "import"
    || typeof status.sessionId !== "string" || status.sessionId.trim().length === 0
    || !Number.isSafeInteger(status.chunkSizeBytes)
    || status.chunkSizeBytes <= 0
    || status.chunkSizeBytes > PENDING_MEDIA_READ_CHUNK_BYTES
    || !Number.isSafeInteger(status.chunkCount)
    || status.chunkCount !== Math.ceil(attempt.sizeBytes / status.chunkSizeBytes)
    || !Array.isArray(status.receivedChunkIndexes)
    || !Array.isArray(status.missingChunkIndexes)
    || typeof status.complete !== "boolean") {
    throw new Error("Transfer import session has invalid chunk metadata");
  }

  const received = new Set<number>();
  for (const index of status.receivedChunkIndexes) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= status.chunkCount || received.has(index)) {
      throw new Error("Transfer import session has invalid chunk metadata");
    }
    received.add(index);
  }

  const missing = new Set<number>();
  for (const index of status.missingChunkIndexes) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= status.chunkCount || missing.has(index) || received.has(index)) {
      throw new Error("Transfer import session has invalid chunk metadata");
    }
    missing.add(index);
  }

  if (received.size + missing.size !== status.chunkCount || status.complete !== (missing.size === 0)) {
    throw new Error("Transfer import session has invalid chunk metadata");
  }
}

function validateExportSession(transfer: HouseholdTransferSession): void {
  if (transfer.direction !== "export"
    || typeof transfer.sessionId !== "string" || transfer.sessionId.trim().length === 0
    || !Number.isSafeInteger(transfer.sizeBytes) || transfer.sizeBytes <= 0
    || transfer.sizeBytes > 128 * 1024 * 1024
    || typeof transfer.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(transfer.sha256)
    || !Number.isSafeInteger(transfer.chunkSizeBytes) || transfer.chunkSizeBytes <= 0
    || transfer.chunkSizeBytes > PENDING_MEDIA_READ_CHUNK_BYTES
    || transfer.chunkCount !== Math.ceil(transfer.sizeBytes / transfer.chunkSizeBytes)) {
    throw new Error("Transfer export session has invalid chunk metadata");
  }
}

function pendingMediaKind(value: string): value is HouseholdTransferPendingMediaKind {
  return value === "receipt_draft_create" || value === "receipt_native_create" || value === "receipt_manual_intake_recover" || value === "receipt_recovery_photo_upload";
}

function pendingMediaPayload(operation: HouseholdTransferPendingOperation): {
  payload: Record<string, unknown>;
  uri: string;
  originalName: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(operation.payloadJson);
  } catch {
    throw new Error(`Pending operation ${operation.operationId} has invalid payload JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Pending operation ${operation.operationId} has invalid media payload`);
  }
  const payload = parsed as Record<string, unknown>;
  if (typeof payload.uri !== "string" || !payload.uri) {
    throw new Error(`Pending operation ${operation.operationId} has no retained media URI`);
  }
  if (typeof payload.originalName !== "string" || !payload.originalName) {
    throw new Error(`Pending operation ${operation.operationId} has no original media name`);
  }
  return { payload, uri: payload.uri, originalName: payload.originalName };
}

const PENDING_MEDIA_READ_CHUNK_BYTES = 512 * 1024;
const MAX_EXPORT_INPUT_BYTES = 128 * 1024 * 1024;

function writePendingMediaObject(
  operation: HouseholdTransferPendingOperation,
  kind: HouseholdTransferPendingMediaKind,
  write: (text: string) => void,
  originalDigest?: string,
): void {
  const { uri, payload } = pendingMediaPayload(operation);
  const file = new File(originalDigest ? uri + ".heic" : uri);
  const operationId = originalDigest ? `original:${operation.operationId}` : operation.operationId;
  const expectedSizeBytes = file.size;
  if (!file.exists || !Number.isSafeInteger(expectedSizeBytes) || expectedSizeBytes <= 0) {
    throw new Error(`Pending operation ${operation.operationId} retained media is unavailable`);
  }

  const digest = createSha256Digest();
  write(JSON.stringify({ operationId, kind }).slice(0, -1) + ',"bytesBase64":"');
  const handle = file.open();
  let sizeBytes = 0;
  let remainder = new Uint8Array(0);
  try {
    while (sizeBytes < expectedSizeBytes) {
      const bytes = handle.readBytes(Math.min(PENDING_MEDIA_READ_CHUNK_BYTES, expectedSizeBytes - sizeBytes));
      if (bytes.length === 0 || bytes.length > expectedSizeBytes - sizeBytes) {
        throw new Error(`Pending operation ${operation.operationId} retained media could not be read completely`);
      }
      digest.update(bytes);
      sizeBytes += bytes.length;

      let input = bytes;
      if (remainder.length > 0) {
        input = new Uint8Array(remainder.length + bytes.length);
        input.set(remainder);
        input.set(bytes, remainder.length);
      }
      const completeLength = input.length - input.length % 3;
      if (completeLength > 0) write(bytesToBase64(input.subarray(0, completeLength)));
      remainder = input.slice(completeLength);
    }
    if (file.size !== expectedSizeBytes) {
      throw new Error(`Pending operation ${operation.operationId} retained media changed while it was being read`);
    }
    if (remainder.length > 0) write(bytesToBase64(remainder));
  } finally {
    handle.close();
  }

  const sha256 = digest.hex();
  if (originalDigest && originalDigest !== sha256) throw new Error("The HEIC original changed before export");
  if (!originalDigest) verifyNativeMedia(kind, payload, sha256, sizeBytes);
  write(`",${JSON.stringify({ sha256, sizeBytes }).slice(1)}`);
}

function verifyNativeMedia(kind: HouseholdTransferPendingMediaKind, payload: unknown, sha256: string, sizeBytes: number): void {
  if (kind !== "receipt_native_create" && kind !== "receipt_manual_intake_recover") return;
  const { nativeSubmission } = kind === "receipt_native_create"
    ? nativeReceiptCommandSchema.parse(payload) : manualReceiptRecoveryCommandSchema.parse(payload);
  if (!nativeSubmission) return;
  if (nativeSubmission.imageSha256 !== sha256 || nativeSubmission.imageSizeBytes !== sizeBytes) {
    throw new Error("Transferred image does not match native receipt evidence");
  }
}

function exportInputDirectory() {
  return new Directory(Paths.document, "household-transfer-exports");
}

function releaseExportInput(uri: string): void {
  if (!uri.startsWith(`${exportInputDirectory().uri.replace(/\/$/, "")}/`)) return;
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    // The completed export remains valid if private-file cleanup is deferred.
  }
}

async function stageExportWithPendingMedia(
  pendingOperations: HouseholdTransferPendingOperation[],
): Promise<HouseholdTransferImportAttemptRecord> {
  const directory = exportInputDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const file = new File(directory, `export-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.json`);
  file.create();
  try {
    const encoder = new TextEncoder();
    const digest = createSha256Digest();
    const handle = file.open();
    let sizeBytes = 0;
    const write = (text: string) => {
      const bytes = encoder.encode(text);
      sizeBytes += bytes.length;
      if (sizeBytes > MAX_EXPORT_INPUT_BYTES) {
        throw new Error("Pending changes exceed the 128 MiB transfer limit. Keep the original installation and photos.");
      }
      handle.writeBytes(bytes);
      digest.update(bytes);
    };
    try {
      write('{"pendingOperations":[');
      for (const [index, operation] of pendingOperations.entries()) {
        if (index > 0) write(",");
        write(JSON.stringify(operation));
      }
      write('],"pendingMedia":{"objects":[');
      let first = true;
      for (const operation of pendingOperations) {
        if (!pendingMediaKind(operation.kind)) continue;
        if (!first) write(",");
        first = false;
        writePendingMediaObject(operation, operation.kind, write);
        const original = operation.kind !== "receipt_recovery_photo_upload" && receiptOriginalDigest(pendingMediaPayload(operation).uri);
        if (original) {
          write(",");
          writePendingMediaObject(operation, operation.kind, write, original);
        }
      }
      write("]}}");
    } finally {
      handle.close();
    }
    const sha256 = digest.hex();
    if (file.size !== sizeBytes) throw new Error("Pending export input was not written completely");
    return { fileUri: file.uri, sizeBytes, sha256, sessionId: null };
  } catch (error) {
    releaseExportInput(file.uri);
    throw error;
  }
}

// Each API call uses the currently active credentials. Never continue a transfer
// across sign-out or reauthentication, even when the member IDs are identical.
function requireTransferSession(identity: MobileRequestIdentity): void {
  if (activeMobileRequestIdentity() !== identity) {
    throw new Error("Household session changed. Reopen Household to resume the transfer.");
  }
}

async function exportInputStatusForAttempt(
  identity: MobileRequestIdentity,
  attempt: HouseholdTransferImportAttemptRecord,
  recovery?: HouseholdTransferExportRecovery,
): Promise<HouseholdTransferImportStatus> {
  if (attempt.sessionId !== null) {
    try {
      const status = await fetchHouseholdTransferExportInput(attempt.sessionId);
      validateImportStatus(status, attempt);
      if (status.sessionId !== attempt.sessionId) throw new Error("Pending export input session identity changed");
      return status;
    } catch (error) {
      if (!(error instanceof ApiRequestError) || error.status !== 404) throw error;
    }
  }
  requireTransferSession(identity);
  const status = await createHouseholdTransferExportInput({ sizeBytes: attempt.sizeBytes, sha256: attempt.sha256 });
  validateImportStatus(status, attempt);
  requireTransferSession(identity);
  await recovery?.onAttemptChange({ ...attempt, sessionId: status.sessionId });
  return status;
}

async function createExportWithPendingMedia(
  identity: MobileRequestIdentity,
  pendingOperations: HouseholdTransferPendingOperation[],
  recovery?: HouseholdTransferExportRecovery,
) {
  const previous = recovery?.previousAttempt;
  const attempt = previous ?? await stageExportWithPendingMedia(pendingOperations);
  const file = new File(attempt.fileUri);
  if (previous) {
    if (!file.exists || file.size !== attempt.sizeBytes || await fileSha256(file) !== attempt.sha256) {
      await recovery?.onAttemptChange(null);
      releaseExportInput(attempt.fileUri);
      throw new Error("The retained export input is unavailable or failed integrity validation. Export again to create a fresh archive.");
    }
  } else {
    try {
      requireTransferSession(identity);
      await recovery?.onAttemptChange(attempt);
    } catch (error) {
      releaseExportInput(attempt.fileUri);
      throw error;
    }
  }
  try {
    requireTransferSession(identity);
    const status = await exportInputStatusForAttempt(identity, attempt, recovery);
    for (const index of status.missingChunkIndexes) {
      const bytes = readExactChunk(file, index, status.chunkSizeBytes, attempt.sizeBytes);
      requireTransferSession(identity);
      const uploaded = await uploadHouseholdTransferExportInputChunk(status.sessionId, index, bytesToBase64(bytes));
      if (uploaded.index !== index || uploaded.sizeBytes !== bytes.length || uploaded.sha256 !== sha256Hex(bytes)) {
        throw new Error(`Pending export input chunk ${index} failed integrity validation`);
      }
    }
    requireTransferSession(identity);
    return { transfer: await finalizeHouseholdTransferExportInput(status.sessionId), fileUri: attempt.fileUri };
  } catch (error) {
    // A definite size rejection needs a fresh snapshot after pending work changes.
    // Keep the durable queue, originals and any interrupted or ambiguous attempt.
    if (recovery && error instanceof ApiRequestError && error.status === 413) {
      requireTransferSession(identity);
      await recovery.onAttemptChange(null);
      releaseExportInput(attempt.fileUri);
    }
    throw error;
  } finally {
    if (!recovery) releaseExportInput(attempt.fileUri);
  }
}

const PENDING_MEDIA_BASE64_CHUNK_CHARS = 16 * 1024;

function pendingMediaTemporaryFile(fileId: string, sha256: string): File {
  const directory = new Directory(Paths.cache, "household-transfer-media");
  directory.create({ idempotent: true, intermediates: true });
  const file = new File(directory, `transfer-${fileId}-${sha256}.tmp`);
  file.create({ overwrite: true });
  return file;
}

function extractPendingMediaToFile(
  archive: File,
  fileId: string,
  descriptor: HouseholdTransferPendingMediaDescriptor,
): File {
  const range = descriptor.archiveRange;
  if (typeof range !== "object" || range === null) {
    throw new Error(`Transferred pending media for ${descriptor.operationId} has an invalid archive range`);
  }
  const { start, end } = range;
  const encodedSize = end - start;
  if (
    !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start ||
    end > archive.size || encodedSize % 4 !== 0 || encodedSize !== Math.ceil(descriptor.sizeBytes / 3) * 4
  ) {
    throw new Error(`Transferred pending media for ${descriptor.operationId} has an invalid archive range`);
  }

  const temporary = pendingMediaTemporaryFile(fileId, descriptor.sha256);
  let sourceHandle: ReturnType<File["open"]> | null = null;
  let destinationHandle: ReturnType<File["open"]> | null = null;
  let complete = false;
  try {
    sourceHandle = archive.open();
    destinationHandle = temporary.open();
    sourceHandle.offset = start;
    let remaining = encodedSize;
    let sizeBytes = 0;
    let padded = false;
    while (remaining > 0) {
      const readLength = Math.min(PENDING_MEDIA_BASE64_CHUNK_CHARS, remaining);
      const encodedBytes = sourceHandle.readBytes(readLength);
      if (encodedBytes.length !== readLength) {
        throw new Error(`Transferred pending media for ${descriptor.operationId} is incomplete`);
      }
      const encoded = String.fromCharCode(...encodedBytes);
      if (padded) throw new Error(`Transferred pending media for ${descriptor.operationId} is not canonical base64`);
      let bytes: Uint8Array;
      try {
        bytes = base64ToBytes(encoded);
      } catch {
        throw new Error(`Transferred pending media for ${descriptor.operationId} is not canonical base64`);
      }
      if (encoded.includes("=")) {
        if (remaining !== readLength) {
          throw new Error(`Transferred pending media for ${descriptor.operationId} is not canonical base64`);
        }
        padded = true;
      }
      sizeBytes += bytes.length;
      if (sizeBytes > descriptor.sizeBytes) {
        throw new Error(`Transferred pending media for ${descriptor.operationId} has an invalid size`);
      }
      destinationHandle.writeBytes(bytes);
      remaining -= readLength;
    }
    if (sizeBytes !== descriptor.sizeBytes || temporary.size !== descriptor.sizeBytes) {
      throw new Error(`Transferred pending media for ${descriptor.operationId} has an invalid size`);
    }
    destinationHandle.close();
    destinationHandle = null;
    sourceHandle.close();
    sourceHandle = null;
    complete = true;
    return temporary;
  } finally {
    try {
      destinationHandle?.close();
    } finally {
      try {
        sourceHandle?.close();
      } finally {
        if (!complete && temporary.exists) {
          try {
            temporary.delete();
          } catch {
            // A later import attempt overwrites the deterministic cache file.
          }
        }
      }
    }
  }
}

function materializePendingMedia(
  access: AccessContext,
  pendingState: HouseholdTransferPendingState,
  pendingMedia: HouseholdTransferPendingMediaDescriptor[],
  archive: File,
): { pendingState: HouseholdTransferPendingState; cleanup(): void } {
  const byOperationId = new Map<string, HouseholdTransferPendingMediaDescriptor>();
  for (const object of pendingMedia) {
    if (byOperationId.has(object.operationId)) {
      throw new Error(`Transferred pending media for ${object.operationId} is duplicated`);
    }
    byOperationId.set(object.operationId, object);
  }
  const cleanup: Array<() => void> = [];
  const used = new Set<string>();
  try {
    const operations = pendingState.operations.map((operation) => {
      if (!pendingMediaKind(operation.kind)) return operation;
      const object = byOperationId.get(operation.operationId);
      if (!object) throw new Error(`Pending operation ${operation.operationId} has no transferred media`);
      if (object.kind !== operation.kind) {
        throw new Error(`Transferred pending media for ${operation.operationId} has the wrong kind`);
      }
      if (!/^[a-f0-9]{64}$/.test(object.sha256)) {
        throw new Error(`Transferred pending media for ${operation.operationId} has an invalid SHA-256`);
      }
      if (!Number.isSafeInteger(object.sizeBytes) || object.sizeBytes <= 0) {
        throw new Error(`Transferred pending media for ${operation.operationId} has an invalid size`);
      }
      const { payload, originalName } = pendingMediaPayload(operation);
      verifyNativeMedia(object.kind, payload, object.sha256, object.sizeBytes);
      const digest = operation.kind !== "receipt_recovery_photo_upload" && receiptOriginalDigest(String(payload.uri));
      const original = digest ? byOperationId.get(`original:${operation.operationId}`) : undefined;
      if (digest && (!original || original.sha256 !== digest || original.kind !== operation.kind)) {
        throw new Error("Transferred HEIC original missing or mismatched");
      }
      const fileId = transferredMediaId(access, operation.operationId);
      const temporary = extractPendingMediaToFile(archive, fileId, object);
      let originalFile: File | undefined;
      let materialized: ReturnType<typeof materializeTransferredReceiptSource> |
        ReturnType<typeof materializeTransferredRecoveryPhotoSource>;
      try {
        if (original) {
          originalFile = extractPendingMediaToFile(archive, transferredMediaId(access, original.operationId), original);
          used.add(original.operationId);
        }
        materialized = operation.kind !== "receipt_recovery_photo_upload"
          ? materializeTransferredReceiptSource({
            ...(original && originalFile ? { original: { uri: originalFile.uri, sha256: original.sha256, sizeBytes: original.sizeBytes } } : {}),
            fileId,
            sha256: object.sha256,
            originalName,
            sizeBytes: object.sizeBytes,
            sourceUri: temporary.uri,
          })
          : materializeTransferredRecoveryPhotoSource({
            fileId,
            sha256: object.sha256,
            originalName,
            sizeBytes: object.sizeBytes,
            sourceUri: temporary.uri,
          });
      } finally {
        for (const file of [originalFile, temporary]) {
          try {
            if (file?.exists) file.delete();
          } catch {
            // Cache cleanup can be retried on the next import.
          }
        }
      }
      if (materialized.created) {
        cleanup.push(() => {
          if (operation.kind !== "receipt_recovery_photo_upload") releaseReceiptSource(materialized.uri);
          else releaseRecoveryPhotoSource(materialized.uri);
        });
      }
      used.add(operation.operationId);
      const serialized = serializeOutboxPayload({ ...payload, uri: materialized.uri });
      return { ...operation, ...serialized };
    });
    if (used.size !== pendingMedia.length) throw new Error("Transfer contains unreferenced pending media");
    return {
      pendingState: { ...pendingState, operations },
      cleanup: () => cleanup.reverse().forEach((release) => release()),
    };
  } catch (error) {
    cleanup.reverse().forEach((release) => release());
    throw error;
  }
}

export async function exportHouseholdTransferArchive(
  identity: MobileRequestIdentity,
  pendingOperations: HouseholdTransferPendingOperation[] = [],
  recovery?: HouseholdTransferExportRecovery,
): Promise<HouseholdTransferExportResult | null> {
  const nativeFileWriter = NativeModules.HouseholdTransferFileWriter as HouseholdTransferFileWriterModule | undefined;
  requireTransferSession(identity);
  let directoryUri: string;
  try {
    directoryUri = (await Directory.pickDirectoryAsync(process.env.EXPO_PUBLIC_HOUSEHOLD_TRANSFER_EXPORT_INITIAL_URI)).uri;
  } catch (error) {
    if (pickerWasCancelled(error)) return null;
    throw error;
  }
  requireTransferSession(identity);
  const directory = new Directory(directoryUri);
  const staged = recovery?.previousAttempt || pendingOperations.some((operation) => pendingMediaKind(operation.kind))
    ? await createExportWithPendingMedia(identity, pendingOperations, recovery)
    : null;
  const transfer = staged?.transfer ?? await createHouseholdTransferExport({ pendingOperations, pendingMedia: [] });
  requireTransferSession(identity);
  validateExportSession(transfer);
  const fileName = transferFileName();
  const file = directory.createFile(fileName, "application/json");
  const contentUriWriter = file.uri.startsWith("content://")
    ? nativeFileWriter
    : undefined;
  if (file.uri.startsWith("content://") && !contentUriWriter) {
    if (file.exists) file.delete();
    throw new Error("Android household transfer file writer is unavailable");
  }
  const handle = contentUriWriter ? null : file.open();
  const digest = createSha256Digest();
  try {
    for (let index = 0; index < transfer.chunkCount; index += 1) {
      requireTransferSession(identity);
      const chunk = await fetchHouseholdTransferExportChunk(transfer.sessionId, index);
      requireTransferSession(identity);
      const bytes = base64ToBytes(chunk.bytesBase64);
      const expectedSize = expectedChunkSize(
        transfer.sizeBytes,
        transfer.chunkSizeBytes,
        transfer.chunkCount,
        index,
      );
      if (chunk.index !== index || chunk.sizeBytes !== expectedSize || bytes.length !== expectedSize) {
        throw new Error(`Transfer export chunk ${index} has unexpected metadata`);
      }
      if (sha256Hex(bytes) !== chunk.sha256) throw new Error(`Transfer export chunk ${index} failed integrity validation`);
      if (contentUriWriter) {
        await contentUriWriter.writeChunk(file.uri, chunk.bytesBase64, index > 0);
        requireTransferSession(identity);
      } else {
        handle?.writeBytes(bytes);
      }
      digest.update(bytes);
    }
  } catch (error) {
    handle?.close();
    if (file.exists) file.delete();
    throw error;
  }
  handle?.close();
  if (file.size !== transfer.sizeBytes || digest.hex() !== transfer.sha256) {
    if (file.exists) file.delete();
    throw new Error("Transfer export failed archive integrity validation");
  }
  if (staged && recovery) {
    await recovery.onAttemptChange(null);
    releaseExportInput(staged.fileUri);
  }
  return { fileName, fileUri: file.uri, sizeBytes: transfer.sizeBytes, sha256: transfer.sha256 };
}

async function importStatusForAttempt(
  identity: MobileRequestIdentity,
  attempt: HouseholdTransferImportAttempt,
  onAttemptChange: (attempt: HouseholdTransferImportAttempt) => Promise<void>,
): Promise<HouseholdTransferImportStatus> {
  if (attempt.sessionId !== null) {
    try {
      const status = await fetchHouseholdTransferImport(attempt.sessionId);
      validateImportStatus(status, attempt);
      if (status.sessionId !== attempt.sessionId) throw new Error("Transfer import session identity changed");
      return status;
    } catch (error) {
      if (!(error instanceof ApiRequestError) || error.status !== 404) throw error;
    }
  }
  requireTransferSession(identity);
  const status = await createHouseholdTransferImport({
    sizeBytes: attempt.sizeBytes,
    sha256: attempt.sha256,
  });
  validateImportStatus(status, attempt);
  requireTransferSession(identity);
  await onAttemptChange({ ...attempt, sessionId: status.sessionId });
  return status;
}

async function newImportAttempt(
  identity: MobileRequestIdentity,
  onAttemptChange: (attempt: HouseholdTransferImportAttempt) => Promise<void>,
): Promise<HouseholdTransferImportAttempt | null> {
  let picked;
  try {
    picked = await File.pickFileAsync(undefined, "*/*");
  } catch (error) {
    if (pickerWasCancelled(error)) return null;
    throw error;
  }
  requireTransferSession(identity);
  const file = Array.isArray(picked) ? picked[0] : picked;
  if (!file) return null;
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new Error("Transfer archive is empty or unreadable");
  const retained = await retainImportArchive(file);
  try {
    const digest = await fileSha256(retained);
    const attempt = {
      fileUri: retained.uri,
      sizeBytes: retained.size,
      sha256: digest,
      sessionId: null,
    };
    requireTransferSession(identity);
    await onAttemptChange(attempt);
    return attempt;
  } catch (error) {
    releaseImportArchive(retained.uri);
    throw error;
  }
}

export async function importHouseholdTransferArchive(
  identity: MobileRequestIdentity,
  previousAttempt: HouseholdTransferImportAttempt | null,
  onAttemptChange: (attempt: HouseholdTransferImportAttempt | null) => Promise<void>,
  restorePendingState?: (pendingState: HouseholdTransferPendingState) => Promise<void>,
): Promise<HouseholdTransferImportOutcome | null> {
  requireTransferSession(identity);
  const access = mobileRequestAccess(identity);
  const resuming = previousAttempt !== null;
  const attempt = previousAttempt ?? await newImportAttempt(identity, onAttemptChange);
  if (!attempt) return null;

  const file = new File(attempt.fileUri);
  if (!file.exists || file.size !== attempt.sizeBytes) {
    await onAttemptChange(null);
    releaseImportArchive(attempt.fileUri);
    throw new Error("The selected transfer archive is no longer available");
  }
  if (resuming && await fileSha256(file) !== attempt.sha256) {
    await onAttemptChange(null);
    releaseImportArchive(attempt.fileUri);
    throw new Error("The retained transfer archive failed integrity validation");
  }
  requireTransferSession(identity);
  const status = await importStatusForAttempt(identity, attempt, onAttemptChange);

  for (const index of status.missingChunkIndexes) {
    const bytes = readExactChunk(file, index, status.chunkSizeBytes, status.sizeBytes);
    requireTransferSession(identity);
    const uploaded = await uploadHouseholdTransferImportChunk(status.sessionId, index, bytesToBase64(bytes));
    if (uploaded.index !== index || uploaded.sizeBytes !== bytes.length || uploaded.sha256 !== sha256Hex(bytes)) {
      throw new Error(`Transfer import chunk ${index} failed integrity validation`);
    }
  }

  requireTransferSession(identity);
  const result = await finalizeHouseholdTransferImport(status.sessionId);
  requireTransferSession(identity);
  if (result.pendingState) {
    if (!restorePendingState) throw new Error("Transfer archive contains pending work but no local restore target is available");
    if (result.pendingState.memberId !== access.memberId) throw new Error("Transferred pending work belongs to another member");
    const materialized = materializePendingMedia(access, result.pendingState, result.pendingMedia ?? [], file);
    try {
      await restorePendingState(materialized.pendingState);
    } catch (error) {
      materialized.cleanup();
      throw error;
    }
  } else if ((result.pendingMedia?.length ?? 0) > 0) {
    throw new Error("Transfer archive contains pending media without pending work");
  }
  requireTransferSession(identity);
  await onAttemptChange(null);
  releaseImportArchive(attempt.fileUri);
  return {
    insertedRecords: result.insertedRecords,
    existingRecords: result.existingRecords,
    ...(result.legacyStocktakeEvidenceMissing ? { legacyStocktakeEvidenceMissing: true } : {}),
  };
}
