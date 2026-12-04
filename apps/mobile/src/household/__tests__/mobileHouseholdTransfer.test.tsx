import { matchesAcceptedReceiptSource } from "../../receipts/intake/receiptSource";
import * as ExpoFileSystem from "expo-file-system";
import { NativeModules } from "react-native";
import {
  ApiRequestError,
  createHouseholdTransferExport,
  createHouseholdTransferImport,
  fetchHouseholdTransferExportChunk,
  fetchHouseholdTransferImport,
  finalizeHouseholdTransferImport,
  uploadHouseholdTransferImportChunk,
} from "../../api";
import {
  exportHouseholdTransferArchive,
  importHouseholdTransferArchive,
  type HouseholdTransferImportAttempt,
} from "../mobileHouseholdTransfer";

jest.mock("../transferBytes", () => ({
  base64ToBytes: jest.fn((value: string) => Uint8Array.from(value.split(",").map(Number))),
  bytesToBase64: jest.fn((bytes: Uint8Array) => Array.from(bytes).join(",")),
  createSha256Digest: jest.fn(() => ({
    update: jest.fn(),
    hex: jest.fn(() => "a".repeat(64)),
  })),
  sha256Hex: jest.fn(() => "a".repeat(64)),
}));

jest.mock("../../api", () => ({
  ApiRequestError: class ApiRequestError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  createHouseholdTransferExport: jest.fn(),
  createHouseholdTransferImport: jest.fn(),
  fetchHouseholdTransferExportChunk: jest.fn(),
  fetchHouseholdTransferImport: jest.fn(),
  finalizeHouseholdTransferImport: jest.fn(),
  uploadHouseholdTransferImportChunk: jest.fn(),
}));

jest.mock("expo-file-system", () => {
  const files = new Map<string, Uint8Array>();
  const deletedUris: string[] = [];

  function joinUri(parts: string[]): string {
    return parts.map((part, index) => index === 0 ? part.replace(/\/$/, "") : part.replace(/^\//, "")).join("/");
  }

  class MockDirectory {
    static pickDirectoryAsync = jest.fn();
    readonly uri: string;

    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = joinUri(parts.map((part) => typeof part === "string" ? part : part.uri));
    }

    create(): void {}

    createFile(name: string): MockFile {
      const file = new MockFile(this, name);
      files.set(file.uri, new Uint8Array());
      return file;
    }
  }

  class MockFile {
    static pickFileAsync = jest.fn();
    readonly uri: string;

    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = joinUri(parts.map((part) => typeof part === "string" ? part : part.uri));
    }

    get exists(): boolean {
      return files.has(this.uri);
    }

    get size(): number {
      return files.get(this.uri)?.length ?? 0;
    }

    create(options?: { overwrite?: boolean }): void {
      if (this.exists && !options?.overwrite) throw new Error("File already exists");
      files.set(this.uri, new Uint8Array());
    }

    write(bytes: Uint8Array): void {
      files.set(this.uri, bytes.slice());
    }

    copy(destination: MockFile): void {
      if (this.uri.startsWith("content://")) {
        throw new Error("This method cannot be used with content URIs");
      }
      const bytes = files.get(this.uri);
      if (!bytes) throw new Error("Source file does not exist");
      files.set(destination.uri, bytes.slice());
    }

    delete(): void {
      files.delete(this.uri);
      deletedUris.push(this.uri);
    }

    open(): {
      offset: number | null;
      readBytes(length: number): Uint8Array;
      writeBytes(bytes: Uint8Array): void;
      close(): void;
    } {
      if (this.uri.startsWith("content://")) {
        throw new Error("This method cannot be used with content URIs");
      }
      const file = this;
      let offset = 0;
      return {
        get offset() {
          return offset;
        },
        set offset(value: number | null) {
          offset = value ?? 0;
        },
        readBytes(length: number) {
          const bytes = files.get(file.uri) ?? new Uint8Array();
          const result = bytes.slice(offset, offset + length);
          offset += result.length;
          return result;
        },
        writeBytes(bytes: Uint8Array) {
          const current = files.get(file.uri) ?? new Uint8Array();
          const next = new Uint8Array(Math.max(current.length, offset + bytes.length));
          next.set(current);
          next.set(bytes, offset);
          offset += bytes.length;
          files.set(file.uri, next);
        },
        close() {},
      };
    }
  }

  return {
    Directory: MockDirectory,
    File: MockFile,
    Paths: { document: "file:///documents" },
    __files: files,
    __deletedUris: deletedUris,
  };
});

type FileSystemMock = typeof ExpoFileSystem & {
  __files: Map<string, Uint8Array>;
  __deletedUris: string[];
};

const fileSystem = ExpoFileSystem as FileSystemMock;
const createImport = jest.mocked(createHouseholdTransferImport);
const fetchImport = jest.mocked(fetchHouseholdTransferImport);
const finalizeImport = jest.mocked(finalizeHouseholdTransferImport);
const uploadImportChunk = jest.mocked(uploadHouseholdTransferImportChunk);
const createExport = jest.mocked(createHouseholdTransferExport);
const fetchExportChunk = jest.mocked(fetchHouseholdTransferExportChunk);
const pickFile = jest.mocked(ExpoFileSystem.File.pickFileAsync);
const pickDirectory = jest.mocked(ExpoFileSystem.Directory.pickDirectoryAsync);

const digest = "a".repeat(64);
const retainedDirectoryUri = "file:///documents/household-transfer-imports";

function importStatus(sessionId: string, missingChunkIndexes: number[] = []) {
  return {
    sessionId,
    direction: "import" as const,
    sizeBytes: 3,
    sha256: digest,
    chunkSizeBytes: 3,
    chunkCount: 1,
    expiresAt: "2026-11-27T00:00:00.000Z",
    receivedChunkIndexes: missingChunkIndexes.length === 0 ? [0] : [],
    missingChunkIndexes,
    complete: missingChunkIndexes.length === 0,
  };
}

function retainedAttempt(sessionId = "import-existing"): HouseholdTransferImportAttempt {
  return {
    fileUri: `${retainedDirectoryUri}/import-existing.json`,
    sizeBytes: 3,
    sha256: digest,
    sessionId,
  };
}

function transferPendingState() {
  return {
    content: "mobile_outbox_v1" as const,
    memberId: "member-transfer",
    operations: [{
      operationId: "transfer-pending-0001",
      kind: "consume",
      payloadJson: '{"kind":"consume","lotId":"lot:one","quantity":1,"unit":"piece"}',
      payloadHash: "fnv1a32:12345678",
      eventAt: "2026-11-26T01:05:00.000Z",
      state: "pending" as const,
      attempts: 1,
      lastError: "offline",
      createdAt: "2026-11-26T01:05:00.000Z",
    }],
  };
}

function pendingPayloadDigest(payloadJson: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < payloadJson.length; index += 1) {
    hash ^= payloadJson.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function mediaTransferPendingState() {
  const receiptPayloadJson = JSON.stringify({
    originalName: "receipt-transfer.jpg",
    sessionId: "receipt-session-transfer",
    uri: "file:///documents/receipt-sources/source-receipt-transfer.jpg",
  });
  const recoveryPayloadJson = JSON.stringify({
    draftId: "draft-transfer",
    originalName: "recovery-transfer.jpg",
    photoId: "photo-transfer",
    uri: "file:///documents/receipt-recovery-media/source-recovery-transfer.jpg",
  });
  return {
    content: "mobile_outbox_v1" as const,
    memberId: "member-transfer",
    operations: [
      {
        operationId: "transfer-receipt-0001",
        kind: "receipt_draft_create",
        payloadJson: receiptPayloadJson,
        payloadHash: pendingPayloadDigest(receiptPayloadJson),
        eventAt: "2026-11-26T01:10:00.000Z",
        state: "pending" as const,
        attempts: 1,
        lastError: "offline",
        createdAt: "2026-11-26T01:10:00.000Z",
      },
      {
        operationId: "transfer-recovery-0001",
        kind: "receipt_recovery_photo_upload",
        payloadJson: recoveryPayloadJson,
        payloadHash: pendingPayloadDigest(recoveryPayloadJson),
        eventAt: "2026-11-26T01:11:00.000Z",
        state: "pending" as const,
        attempts: 2,
        lastError: "offline",
        createdAt: "2026-11-26T01:11:00.000Z",
      },
    ],
  };
}

function mediaObject(
  operationId: string,
  kind: "receipt_draft_create" | "receipt_recovery_photo_upload" | "receipt_manual_intake_recover",
  bytesBase64: string,
) {
  return {
    operationId,
    kind,
    sha256: digest,
    sizeBytes: bytesBase64.split(",").length,
    bytesBase64,
  };
}

beforeEach(() => {
  fileSystem.__files.clear();
  fileSystem.__deletedUris.length = 0;
  (NativeModules as Record<string, unknown>).HouseholdTransferFileWriter = {
    writeChunk: jest.fn(async (uri: string, bytesBase64: string, append: boolean) => {
      const bytes = Uint8Array.from(bytesBase64.split(",").map(Number));
      const current = append ? fileSystem.__files.get(uri) ?? new Uint8Array() : new Uint8Array();
      const next = new Uint8Array(current.length + bytes.length);
      next.set(current);
      next.set(bytes, current.length);
      fileSystem.__files.set(uri, next);
    }),
    copyToFile: jest.fn(async (sourceUri: string, destinationUri: string) => {
      const bytes = fileSystem.__files.get(sourceUri);
      if (!bytes) throw new Error("Source file does not exist");
      fileSystem.__files.set(destinationUri, bytes.slice());
    }),
  };
});

test.each([
  "The file picker was cancelled by the user",
  "File picking was cancelled by the user",
])("import treats picker cancellation as a no-op: %s", async (message) => {
  pickFile.mockRejectedValueOnce(new Error(message));
  const onAttemptChange = jest.fn(async () => {});

  await expect(importHouseholdTransferArchive(null, onAttemptChange)).resolves.toBeNull();
  expect(onAttemptChange).not.toHaveBeenCalled();
  expect(createImport).not.toHaveBeenCalled();
});

test("export treats picker cancellation as a no-op", async () => {
  pickDirectory.mockRejectedValueOnce(new Error("The file picker was cancelled by the user"));

  await expect(exportHouseholdTransferArchive()).resolves.toBeNull();
  expect(createExport).not.toHaveBeenCalled();
});

test("export writes Android SAF content URIs without opening them as files", async () => {
  const directoryUri = "content://com.android.externalstorage.documents/tree/primary%3AGrocehouseTransferQA";
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory(directoryUri));
  createExport.mockResolvedValueOnce({
    sessionId: "export-saf",
    direction: "export",
    sizeBytes: 4,
    sha256: digest,
    chunkSizeBytes: 2,
    chunkCount: 2,
    expiresAt: "2026-11-27T00:00:00.000Z",
  });
  fetchExportChunk
    .mockResolvedValueOnce({ index: 0, sizeBytes: 2, sha256: digest, bytesBase64: "1,2" })
    .mockResolvedValueOnce({ index: 1, sizeBytes: 2, sha256: digest, bytesBase64: "3,4" });

  const result = await exportHouseholdTransferArchive();

  const writer = NativeModules.HouseholdTransferFileWriter as {
    writeChunk: jest.Mock;
  };
  expect(writer.writeChunk.mock.calls).toEqual([
    [expect.stringMatching(/^content:\/\//), "1,2", false],
    [expect.stringMatching(/^content:\/\//), "3,4", true],
  ]);
  expect(result).toEqual(expect.objectContaining({ sizeBytes: 4, sha256: digest }));
  expect(Array.from(fileSystem.__files.get(result?.fileUri ?? "") ?? [])).toEqual([1, 2, 3, 4]);
});

test("export embeds retained receipt and recovery media for transferable pending work", async () => {
  const pendingState = mediaTransferPendingState();
  const receiptUri = JSON.parse(pendingState.operations[0]!.payloadJson).uri as string;
  const recoveryUri = JSON.parse(pendingState.operations[1]!.payloadJson).uri as string;
  fileSystem.__files.set(receiptUri, Uint8Array.from([7, 8]));
  fileSystem.__files.set(recoveryUri, Uint8Array.from([9, 10, 11]));
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  createExport.mockResolvedValueOnce({
    sessionId: "export-media",
    direction: "export",
    sizeBytes: 1,
    sha256: digest,
    chunkSizeBytes: 1,
    chunkCount: 1,
    expiresAt: "2026-11-27T00:00:00.000Z",
  });
  fetchExportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 1, sha256: digest, bytesBase64: "12" });

  await expect(exportHouseholdTransferArchive(pendingState.operations)).resolves.toEqual(
    expect.objectContaining({ sizeBytes: 1, sha256: digest }),
  );

  expect(createExport).toHaveBeenCalledWith({
    pendingOperations: pendingState.operations,
    pendingMedia: [
      mediaObject("transfer-receipt-0001", "receipt_draft_create", "7,8"),
      mediaObject("transfer-recovery-0001", "receipt_recovery_photo_upload", "9,10,11"),
    ],
  });
});

test("export rejects missing retained pending media before creating a server transfer", async () => {
  const pendingState = mediaTransferPendingState();
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));

  await expect(exportHouseholdTransferArchive(pendingState.operations))
    .rejects.toThrow("Pending operation transfer-receipt-0001 retained media is unavailable");

  expect(createExport).not.toHaveBeenCalled();
});

test("pending manual recovery transfers its evidence and retained source into the destination receipt directory", async () => {
  const sessionId = "receipt-session-transfer";
  const operationId = `receipt-manual-recovery:${sessionId}`;
  const uri = "file:///documents/receipt-sources/manual-recovery-source.jpg";
  const evidence = {
    lines: [{ label: "Apple", paidMinor: 199, quantity: { unit: "piece", value: 1 } }],
    printedTotalMinor: 199,
    purchasedAt: "2026-11-26T01:10:00.000Z",
    storeName: "Market",
  };
  const payload = { evidence, originalName: "receipt.jpg", sessionId, uri };
  const payloadJson = JSON.stringify(payload);
  const pendingState = {
    ...transferPendingState(),
    operations: [{
      ...transferPendingState().operations[0]!,
      operationId,
      kind: "receipt_manual_intake_recover",
      payloadJson,
      payloadHash: pendingPayloadDigest(payloadJson),
    }],
  };
  const media = mediaObject(operationId, "receipt_manual_intake_recover", "7,8,9");
  fileSystem.__files.set(uri, Uint8Array.from([7, 8, 9]));
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  createExport.mockResolvedValueOnce({
    sessionId: "export-manual-recovery",
    direction: "export",
    sizeBytes: 1,
    sha256: digest,
    chunkSizeBytes: 1,
    chunkCount: 1,
    expiresAt: "2026-11-27T00:00:00.000Z",
  });
  fetchExportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 1, sha256: digest, bytesBase64: "12" });
  await exportHouseholdTransferArchive(pendingState.operations);
  expect(createExport).toHaveBeenCalledWith({ pendingOperations: pendingState.operations, pendingMedia: [media] });

  const attempt = retainedAttempt("import-manual-recovery");
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fileSystem.__files.delete(uri);
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId));
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 1, existingRecords: 2, pendingState, pendingMedia: [media] });
  const restore = jest.fn(async () => {});
  await importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restore);
  const destinationUri = `file:///documents/receipt-sources/transfer-${encodeURIComponent(operationId)}-${digest}.jpg`;
  const destinationPayloadJson = JSON.stringify({ ...payload, uri: destinationUri });
  expect(restore).toHaveBeenCalledWith({
    ...pendingState,
    operations: [{ ...pendingState.operations[0], payloadJson: destinationPayloadJson, payloadHash: pendingPayloadDigest(destinationPayloadJson) }],
  });
  expect(Array.from(fileSystem.__files.get(destinationUri) ?? [])).toEqual([7, 8, 9]);
  expect(fileSystem.__files.has(uri)).toBe(false);
});

test("new import deletes its retained copy when session setup fails", async () => {
  const pickedUri = "file:///picker/household.json";
  fileSystem.__files.set(pickedUri, Uint8Array.from([1, 2, 3]));
  pickFile.mockResolvedValueOnce(new ExpoFileSystem.File(pickedUri));
  createImport.mockRejectedValueOnce(new Error("staging unavailable"));

  await expect(importHouseholdTransferArchive(null, jest.fn(async () => {})))
    .rejects.toThrow("staging unavailable");

  expect(pickFile).toHaveBeenCalledWith(undefined, "*/*");
  expect(fileSystem.__files.has(pickedUri)).toBe(true);
  expect(fileSystem.__deletedUris).toHaveLength(1);
  expect(fileSystem.__deletedUris[0]).toMatch(/^file:\/\/\/documents\/household-transfer-imports\/import-/);
});

test("content URI import is retained privately and can resume after interruption", async () => {
  const pickedUri = "content://downloads/household.json";
  fileSystem.__files.set(pickedUri, Uint8Array.from([1, 2, 3]));
  pickFile.mockResolvedValueOnce(new ExpoFileSystem.File(pickedUri));
  createImport.mockResolvedValueOnce(importStatus("import-content"));
  fetchImport.mockRejectedValueOnce(new Error("offline"));
  let persistedAttempt: HouseholdTransferImportAttempt | undefined;
  const onAttemptChange = jest.fn(async (attempt: HouseholdTransferImportAttempt | null) => {
    if (attempt) persistedAttempt = attempt;
  });

  await expect(importHouseholdTransferArchive(null, onAttemptChange)).rejects.toThrow("offline");

  if (!persistedAttempt) throw new Error("Import attempt was not persisted");
  const attempt = persistedAttempt;
  const writer = NativeModules.HouseholdTransferFileWriter as {
    copyToFile: jest.Mock;
  };
  expect(attempt.fileUri).toMatch(/^file:\/\/\/documents\/household-transfer-imports\/import-/);
  expect(writer.copyToFile).toHaveBeenCalledWith(pickedUri, attempt.fileUri);
  expect(Array.from(fileSystem.__files.get(attempt.fileUri) ?? [])).toEqual([1, 2, 3]);

  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [0]));
  uploadImportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 3, sha256: digest });
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 1, existingRecords: 0 });
  const resumedAttemptChange = jest.fn(async () => {});

  await expect(importHouseholdTransferArchive(attempt, resumedAttemptChange)).resolves.toEqual({
    insertedRecords: 1,
    existingRecords: 0,
  });
  expect(uploadImportChunk).toHaveBeenCalledWith(attempt.sessionId, 0, "1,2,3");
  expect(resumedAttemptChange).toHaveBeenCalledWith(null);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(false);
});

test("missing retained archive clears the persisted attempt before surfacing the error", async () => {
  const onAttemptChange = jest.fn(async () => {});

  await expect(importHouseholdTransferArchive(retainedAttempt(), onAttemptChange))
    .rejects.toThrow("The selected transfer archive is no longer available");

  expect(onAttemptChange).toHaveBeenCalledTimes(1);
  expect(onAttemptChange).toHaveBeenCalledWith(null);
  expect(fetchImport).not.toHaveBeenCalled();
});

test("expired staging session persists its replacement session before finalizing", async () => {
  const attempt = retainedAttempt("expired-session");
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport.mockRejectedValueOnce(new ApiRequestError("missing", 404));
  createImport.mockResolvedValueOnce(importStatus("replacement-session"));
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 2, existingRecords: 1 });
  const onAttemptChange = jest.fn(async () => {});

  await expect(importHouseholdTransferArchive(attempt, onAttemptChange)).resolves.toEqual({
    insertedRecords: 2,
    existingRecords: 1,
  });

  expect(onAttemptChange.mock.calls).toEqual([
    [{ ...attempt, sessionId: "replacement-session" }],
    [null],
  ]);
  expect(finalizeImport).toHaveBeenCalledWith("replacement-session");
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(false);
});

test("successful resumed import uploads missing chunks, clears persistence, and removes the retained archive", async () => {
  const attempt = retainedAttempt();
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [0]));
  uploadImportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 3, sha256: digest });
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 1, existingRecords: 0 });
  const onAttemptChange = jest.fn(async () => {});

  await expect(importHouseholdTransferArchive(attempt, onAttemptChange)).resolves.toEqual({
    insertedRecords: 1,
    existingRecords: 0,
  });

  expect(uploadImportChunk).toHaveBeenCalledWith(attempt.sessionId, 0, "1,2,3");
  expect(onAttemptChange).toHaveBeenLastCalledWith(null);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(false);
});

test("pending transfer state is restored before import persistence and retained archive are cleared", async () => {
  const attempt = retainedAttempt("import-pending-state");
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId));
  finalizeImport.mockResolvedValueOnce({
    insertedRecords: 1,
    existingRecords: 2,
    pendingState: transferPendingState(),
  });
  const events: string[] = [];
  const onAttemptChange = jest.fn(async (next: HouseholdTransferImportAttempt | null) => {
    events.push(next ? "persist" : "clear");
  });
  const restorePendingState = jest.fn(async () => {
    expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);
    events.push("restore");
  });

  await expect(importHouseholdTransferArchive(attempt, onAttemptChange, restorePendingState)).resolves.toEqual({
    insertedRecords: 1,
    existingRecords: 2,
  });

  expect(restorePendingState).toHaveBeenCalledWith(transferPendingState());
  expect(events).toEqual(["restore", "clear"]);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(false);
});

test("media-backed pending import materializes destination files and rewrites canonical payload identity", async () => {
  const attempt = retainedAttempt("import-pending-media");
  const pendingState = mediaTransferPendingState();
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId));
  finalizeImport.mockResolvedValueOnce({
    insertedRecords: 1,
    existingRecords: 2,
    pendingState,
    pendingMedia: [
      mediaObject("transfer-receipt-0001", "receipt_draft_create", "7,8"),
      mediaObject("transfer-recovery-0001", "receipt_recovery_photo_upload", "9,10,11"),
    ],
  });
  const restored: unknown[] = [];
  const restorePendingState = jest.fn(async (state) => {
    restored.push(state);
  });

  await expect(importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restorePendingState)).resolves.toEqual({
    insertedRecords: 1,
    existingRecords: 2,
  });

  const receiptUri = `file:///documents/receipt-sources/transfer-transfer-receipt-0001-${digest}.jpg`;
  const recoveryUri = `file:///documents/receipt-recovery-media/transfer-transfer-recovery-0001-${digest}.jpg`;
  const receiptPayloadJson = JSON.stringify({
    originalName: "receipt-transfer.jpg",
    sessionId: "receipt-session-transfer",
    uri: receiptUri,
  });
  const recoveryPayloadJson = JSON.stringify({
    draftId: "draft-transfer",
    originalName: "recovery-transfer.jpg",
    photoId: "photo-transfer",
    uri: recoveryUri,
  });
  expect(restored).toEqual([{
    ...pendingState,
    operations: [
      {
        ...pendingState.operations[0],
        payloadJson: receiptPayloadJson,
        payloadHash: pendingPayloadDigest(receiptPayloadJson),
      },
      {
        ...pendingState.operations[1],
        payloadJson: recoveryPayloadJson,
        payloadHash: pendingPayloadDigest(recoveryPayloadJson),
      },
    ],
  }]);
  expect(Array.from(fileSystem.__files.get(receiptUri) ?? [])).toEqual([7, 8]);
  expect(Array.from(fileSystem.__files.get(recoveryUri) ?? [])).toEqual([9, 10, 11]);
});

test("pending media integrity failure leaves the import retained and does not restore local work", async () => {
  const attempt = retainedAttempt("import-pending-media-integrity");
  const pendingState = mediaTransferPendingState();
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId));
  finalizeImport.mockResolvedValueOnce({
    insertedRecords: 0,
    existingRecords: 0,
    pendingState: { ...pendingState, operations: [pendingState.operations[0]!] },
    pendingMedia: [{
      ...mediaObject("transfer-receipt-0001", "receipt_draft_create", "7,8"),
      sha256: "b".repeat(64),
    }],
  });
  const onAttemptChange = jest.fn(async () => {});
  const restorePendingState = jest.fn(async () => {});

  await expect(importHouseholdTransferArchive(attempt, onAttemptChange, restorePendingState))
    .rejects.toThrow("failed integrity validation");

  expect(restorePendingState).not.toHaveBeenCalled();
  expect(onAttemptChange).not.toHaveBeenCalled();
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);
  expect([...fileSystem.__files.keys()].some((uri) => uri.includes("receipt-sources/transfer-"))).toBe(false);
});

test("media-backed restore failure removes materialized files and retry rematerializes deterministically", async () => {
  const attempt = retainedAttempt("import-pending-media-retry");
  const pendingState = mediaTransferPendingState();
  const receiptState = { ...pendingState, operations: [pendingState.operations[0]!] };
  const pendingMedia = [mediaObject("transfer-receipt-0001", "receipt_draft_create", "7,8")];
  const receiptUri = `file:///documents/receipt-sources/transfer-transfer-receipt-0001-${digest}.jpg`;
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport
    .mockResolvedValueOnce(importStatus(attempt.sessionId))
    .mockResolvedValueOnce(importStatus(attempt.sessionId));
  finalizeImport
    .mockResolvedValueOnce({ insertedRecords: 1, existingRecords: 0, pendingState: receiptState, pendingMedia })
    .mockResolvedValueOnce({ insertedRecords: 0, existingRecords: 1, pendingState: receiptState, pendingMedia });
  const onAttemptChange = jest.fn(async () => {});
  const failedRestore = jest.fn(async () => {
    expect(Array.from(fileSystem.__files.get(receiptUri) ?? [])).toEqual([7, 8]);
    throw new Error("local restore failed");
  });

  await expect(importHouseholdTransferArchive(attempt, onAttemptChange, failedRestore))
    .rejects.toThrow("local restore failed");
  expect(fileSystem.__files.has(receiptUri)).toBe(false);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);

  const successfulRestore = jest.fn(async () => {});
  await expect(importHouseholdTransferArchive(attempt, onAttemptChange, successfulRestore)).resolves.toEqual({
    insertedRecords: 0,
    existingRecords: 1,
  });
  expect(fileSystem.__files.has(receiptUri)).toBe(true);
  expect(successfulRestore).toHaveBeenCalledTimes(1);
  expect(onAttemptChange).toHaveBeenLastCalledWith(null);
});

test("duplicate and unreferenced pending media are rejected before local restore", async () => {
  const pendingState = mediaTransferPendingState();
  const receiptState = { ...pendingState, operations: [pendingState.operations[0]!] };
  const receiptMedia = mediaObject("transfer-receipt-0001", "receipt_draft_create", "7,8");

  for (const [sessionId, pendingMedia, expectedMessage] of [
    ["import-pending-media-duplicate", [receiptMedia, receiptMedia], "is duplicated"],
    [
      "import-pending-media-unreferenced",
      [receiptMedia, mediaObject("other-operation", "receipt_draft_create", "9,10")],
      "unreferenced pending media",
    ],
  ] as const) {
    const attempt = retainedAttempt(sessionId);
    fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
    fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId));
    finalizeImport.mockResolvedValueOnce({
      insertedRecords: 0,
      existingRecords: 0,
      pendingState: receiptState,
      pendingMedia: [...pendingMedia],
    });
    const restorePendingState = jest.fn(async () => {});

    await expect(importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restorePendingState))
      .rejects.toThrow(expectedMessage);
    expect(restorePendingState).not.toHaveBeenCalled();
  }
});

test("pending-state restore failure retains the import attempt and archive for an idempotent retry", async () => {
  const attempt = retainedAttempt("import-pending-retry");
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport
    .mockResolvedValueOnce(importStatus(attempt.sessionId))
    .mockResolvedValueOnce(importStatus(attempt.sessionId));
  finalizeImport
    .mockResolvedValueOnce({
      insertedRecords: 3,
      existingRecords: 0,
      pendingState: transferPendingState(),
    })
    .mockResolvedValueOnce({
      insertedRecords: 0,
      existingRecords: 3,
      pendingState: transferPendingState(),
    });
  const onAttemptChange = jest.fn(async () => {});
  const failedRestore = jest.fn(async () => {
    throw new Error("local restore failed");
  });

  await expect(importHouseholdTransferArchive(attempt, onAttemptChange, failedRestore))
    .rejects.toThrow("local restore failed");
  expect(onAttemptChange).not.toHaveBeenCalled();
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);

  const successfulRestore = jest.fn(async () => {});
  await expect(importHouseholdTransferArchive(attempt, onAttemptChange, successfulRestore)).resolves.toEqual({
    insertedRecords: 0,
    existingRecords: 3,
  });
  expect(successfulRestore).toHaveBeenCalledWith(transferPendingState());
  expect(onAttemptChange).toHaveBeenCalledWith(null);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(false);
});

test("pending transfer state without a local restore target retains the import for retry", async () => {
  const attempt = retainedAttempt("import-pending-no-restore");
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId));
  finalizeImport.mockResolvedValueOnce({
    insertedRecords: 1,
    existingRecords: 0,
    pendingState: transferPendingState(),
  });
  const onAttemptChange = jest.fn(async () => {});

  await expect(importHouseholdTransferArchive(attempt, onAttemptChange))
    .rejects.toThrow("Transfer archive contains pending work but no local restore target is available");

  expect(onAttemptChange).not.toHaveBeenCalled();
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);
});


test("accepted receipt provenance checks real bytes across chunk boundaries", () => {
  const uri = "file:///documents/receipt-sources/provenance.jpg";
  const bytes = new Uint8Array(512 * 1024 + 1).fill(7);
  const source = { originalName: "provenance.jpg", sizeBytes: bytes.length, sha256: "42b47b7a78c2a45c3ab9694e86574825450221fe25d23bf505b97af4ca20283b" };
  fileSystem.__files.set(uri, bytes);
  expect(matchesAcceptedReceiptSource(uri, source)).toBe(true);
  expect(matchesAcceptedReceiptSource(uri, { ...source, sizeBytes: bytes.length - 1 })).toBe(false);
  expect(matchesAcceptedReceiptSource(uri, undefined)).toBe(false);
  bytes[bytes.length - 1] = 8;
  expect(matchesAcceptedReceiptSource(uri, source)).toBe(false);
  fileSystem.__files.delete(uri);
  expect(matchesAcceptedReceiptSource(uri, source)).toBe(false);
});
