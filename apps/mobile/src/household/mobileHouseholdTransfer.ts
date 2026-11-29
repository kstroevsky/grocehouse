import { Directory, File, Paths } from "expo-file-system";
import { NativeModules } from "react-native";
import {
  ApiRequestError,
  createHouseholdTransferExport,
  createHouseholdTransferImport,
  fetchHouseholdTransferExportChunk,
  fetchHouseholdTransferImport,
  finalizeHouseholdTransferImport,
  uploadHouseholdTransferImportChunk,
  type HouseholdTransferPendingOperation,
  type HouseholdTransferPendingState,
  type HouseholdTransferImportStatus,
} from "../api";
import { base64ToBytes, bytesToBase64, createSha256Digest, sha256Hex } from "./transferBytes";
import type { HouseholdTransferImportAttemptRecord } from "../localDb/householdTransferAttempts";

export interface HouseholdTransferExportResult {
  fileName: string;
  fileUri: string;
  sizeBytes: number;
  sha256: string;
}

export type HouseholdTransferImportAttempt = HouseholdTransferImportAttemptRecord;

export interface HouseholdTransferImportOutcome {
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

export async function exportHouseholdTransferArchive(
  pendingOperations: HouseholdTransferPendingOperation[] = [],
): Promise<HouseholdTransferExportResult | null> {
  let directoryUri: string;
  try {
    directoryUri = (await Directory.pickDirectoryAsync()).uri;
  } catch (error) {
    if (pickerWasCancelled(error)) return null;
    throw error;
  }
  const directory = new Directory(directoryUri);
  const transfer = await createHouseholdTransferExport({ pendingOperations });
  const fileName = transferFileName();
  const file = directory.createFile(fileName, "application/json");
  const contentUriWriter = file.uri.startsWith("content://")
    ? NativeModules.HouseholdTransferFileWriter as HouseholdTransferFileWriterModule | undefined
    : undefined;
  if (file.uri.startsWith("content://") && !contentUriWriter) {
    if (file.exists) file.delete();
    throw new Error("Android household transfer file writer is unavailable");
  }
  const handle = contentUriWriter ? null : file.open();
  const digest = createSha256Digest();
  try {
    for (let index = 0; index < transfer.chunkCount; index += 1) {
      const chunk = await fetchHouseholdTransferExportChunk(transfer.sessionId, index);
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
  return { fileName, fileUri: file.uri, sizeBytes: transfer.sizeBytes, sha256: transfer.sha256 };
}

async function importStatusForAttempt(
  attempt: HouseholdTransferImportAttempt,
  onAttemptChange: (attempt: HouseholdTransferImportAttempt) => Promise<void>,
): Promise<HouseholdTransferImportStatus> {
  try {
    const status = await fetchHouseholdTransferImport(attempt.sessionId);
    validateImportIdentity(status, attempt);
    return status;
  } catch (error) {
    if (!(error instanceof ApiRequestError) || error.status !== 404) throw error;
    const status = await createHouseholdTransferImport({
      sizeBytes: attempt.sizeBytes,
      sha256: attempt.sha256,
    });
    const nextAttempt = { ...attempt, sessionId: status.sessionId };
    await onAttemptChange(nextAttempt);
    return status;
  }
}

async function newImportAttempt(
  onAttemptChange: (attempt: HouseholdTransferImportAttempt) => Promise<void>,
): Promise<HouseholdTransferImportAttempt | null> {
  let picked;
  try {
    picked = await File.pickFileAsync(undefined, "*/*");
  } catch (error) {
    if (pickerWasCancelled(error)) return null;
    throw error;
  }
  const file = Array.isArray(picked) ? picked[0] : picked;
  if (!file) return null;
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new Error("Transfer archive is empty or unreadable");
  const retained = await retainImportArchive(file);
  try {
    const digest = await fileSha256(retained);
    const status = await createHouseholdTransferImport({ sizeBytes: retained.size, sha256: digest });
    const attempt = {
      fileUri: retained.uri,
      sizeBytes: retained.size,
      sha256: digest,
      sessionId: status.sessionId,
    };
    await onAttemptChange(attempt);
    return attempt;
  } catch (error) {
    releaseImportArchive(retained.uri);
    throw error;
  }
}

export async function importHouseholdTransferArchive(
  previousAttempt: HouseholdTransferImportAttempt | null,
  onAttemptChange: (attempt: HouseholdTransferImportAttempt | null) => Promise<void>,
  restorePendingState?: (pendingState: HouseholdTransferPendingState) => Promise<void>,
): Promise<HouseholdTransferImportOutcome | null> {
  const attempt = previousAttempt ?? await newImportAttempt(onAttemptChange);
  if (!attempt) return null;

  const file = new File(attempt.fileUri);
  if (!file.exists || file.size !== attempt.sizeBytes) {
    await onAttemptChange(null);
    releaseImportArchive(attempt.fileUri);
    throw new Error("The selected transfer archive is no longer available");
  }
  const status = await importStatusForAttempt(attempt, onAttemptChange);
  validateImportIdentity(status, attempt);

  for (const index of status.missingChunkIndexes) {
    const bytes = readExactChunk(file, index, status.chunkSizeBytes, status.sizeBytes);
    const uploaded = await uploadHouseholdTransferImportChunk(status.sessionId, index, bytesToBase64(bytes));
    if (uploaded.index !== index || uploaded.sizeBytes !== bytes.length || uploaded.sha256 !== sha256Hex(bytes)) {
      throw new Error(`Transfer import chunk ${index} failed integrity validation`);
    }
  }

  const result = await finalizeHouseholdTransferImport(status.sessionId);
  if (result.pendingState) {
    if (!restorePendingState) throw new Error("Transfer archive contains pending work but no local restore target is available");
    await restorePendingState(result.pendingState);
  }
  await onAttemptChange(null);
  releaseImportArchive(attempt.fileUri);
  return { insertedRecords: result.insertedRecords, existingRecords: result.existingRecords };
}
