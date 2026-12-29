import { createNativeReceiptSubmission } from "../../receipts/intake/createNativeReceiptSubmission";
import { serializeOutboxPayload } from "../../offline/outbox";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { matchesAcceptedReceiptSource, normalizeReceiptImageSource, retainReceiptSource, releaseReceiptSource } from "../../receipts/intake/receiptSource";
import { releaseRecoveryPhotoSource } from "../../receipts/intake/recoveryMedia";
import * as ExpoFileSystem from "expo-file-system";
import { Alert, NativeModules } from "react-native";
import {
  ApiRequestError,
  createHouseholdTransferExport,
  createHouseholdTransferExportInput,
  createHouseholdTransferImport,
  fetchHouseholdTransferExportChunk,
  fetchHouseholdTransferExportInput,
  fetchHouseholdTransferImport,
  finalizeHouseholdTransferImport,
  finalizeHouseholdTransferExportInput,
  uploadHouseholdTransferExportInputChunk,
  uploadHouseholdTransferImportChunk,
  type HouseholdTransferPendingMediaDescriptor,
  type HouseholdTransferPendingState,
} from "../../api";
import { activateMobileRequestIdentity, clearMobileRequestIdentity } from "../requestIdentity";
import { createSha256Digest } from "../transferBytes";
import {
  exportHouseholdTransferArchive as exportForAccount,
  importHouseholdTransferArchive as importForAccount,
  type HouseholdTransferImportAttempt,
} from "../mobileHouseholdTransfer";

const account = { householdId: "home:a", memberId: "member-transfer" };
const identity = { kind: "legacy" as const, access: account };
const importHouseholdTransferArchive = importForAccount.bind(null, identity);
const exportHouseholdTransferArchive = exportForAccount.bind(null, identity);

function expectedFileId(operationId: string) {
  return createHash("sha256").update(JSON.stringify([account.householdId, account.memberId, operationId])).digest("hex");
}

jest.mock("../transferBytes", () => ({
  transferredMediaId: jest.requireActual("../transferBytes").transferredMediaId,
  base64ToBytes: jest.fn((value: string) => {
    const bytes = Uint8Array.from(globalThis.Buffer.from(value, "base64"));
    if (globalThis.Buffer.from(bytes).toString("base64") !== value) throw new Error("Transfer chunk contains invalid base64");
    return bytes;
  }),
  bytesToBase64: jest.fn((bytes: Uint8Array) => globalThis.Buffer.from(bytes).toString("base64")),
  createSha256Digest: jest.fn(() => ({
    update: jest.fn(),
    hex: jest.fn(() => "a".repeat(64)),
  })),
  sha256Hex: jest.fn(() => "a".repeat(64)),
}));

jest.mock("../../media/imageSource", () => ({
  normalizeImageSourceToJpeg: jest.fn(async () => "file:///converted.jpg"),
  releaseNormalizedImageSource: jest.fn(),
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
  createHouseholdTransferExportInput: jest.fn(),
  createHouseholdTransferImport: jest.fn(),
  fetchHouseholdTransferExportChunk: jest.fn(),
  fetchHouseholdTransferExportInput: jest.fn(),
  fetchHouseholdTransferImport: jest.fn(),
  finalizeHouseholdTransferImport: jest.fn(),
  finalizeHouseholdTransferExportInput: jest.fn(),
  uploadHouseholdTransferExportInputChunk: jest.fn(),
  uploadHouseholdTransferImportChunk: jest.fn(),
}));

jest.mock("expo-file-system", () => {
  const files = new Map<string, Uint8Array>();
  const deletedUris: string[] = [];
  const stats = { maxWriteLength: 0, maxReadLength: 0, readCount: 0 };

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

    move(destination: MockFile): void {
      const bytes = files.get(this.uri);
      if (!bytes) throw new Error("Source file does not exist");
      files.set(destination.uri, bytes.slice());
      files.delete(this.uri);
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
          stats.maxReadLength = Math.max(stats.maxReadLength, length);
          stats.readCount += 1;
          const bytes = files.get(file.uri) ?? new Uint8Array();
          const result = bytes.slice(offset, offset + length);
          offset += result.length;
          return result;
        },
        writeBytes(bytes: Uint8Array) {
          stats.maxWriteLength = Math.max(stats.maxWriteLength, bytes.length);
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
    Paths: { document: "file:///documents", cache: "file:///cache" },
    __files: files,
    __deletedUris: deletedUris,
    __stats: stats,
  };
});

type FileSystemMock = typeof ExpoFileSystem & {
  __files: Map<string, Uint8Array>;
  __deletedUris: string[];
  __stats: { maxWriteLength: number; maxReadLength: number; readCount: number };
};

const fileSystem = ExpoFileSystem as FileSystemMock;
const createImport = jest.mocked(createHouseholdTransferImport);
const fetchImport = jest.mocked(fetchHouseholdTransferImport);
const finalizeImport = jest.mocked(finalizeHouseholdTransferImport);
const uploadImportChunk = jest.mocked(uploadHouseholdTransferImportChunk);
const createExport = jest.mocked(createHouseholdTransferExport);
const createExportInput = jest.mocked(createHouseholdTransferExportInput);
const fetchExportInput = jest.mocked(fetchHouseholdTransferExportInput);
const uploadExportInputChunk = jest.mocked(uploadHouseholdTransferExportInputChunk);
const finalizeExportInput = jest.mocked(finalizeHouseholdTransferExportInput);
const fetchExportChunk = jest.mocked(fetchHouseholdTransferExportChunk);
const pickFile = jest.mocked(ExpoFileSystem.File.pickFileAsync);
const pickDirectory = jest.mocked(ExpoFileSystem.Directory.pickDirectoryAsync);

const digest = "a".repeat(64);
const retainedDirectoryUri = "file:///documents/household-transfer-imports";

function prepareStagedExport() {
  const chunks: Buffer[] = [];
  const chunkSizeBytes = 512 * 1024;
  createExportInput.mockImplementationOnce(async ({ sizeBytes, sha256 }) => {
    const chunkCount = Math.ceil(sizeBytes / chunkSizeBytes);
    return {
      sessionId: "export-input", direction: "import", sizeBytes, sha256, chunkSizeBytes, chunkCount,
      expiresAt: "2026-11-27T00:00:00.000Z", receivedChunkIndexes: [],
      missingChunkIndexes: Array.from({ length: chunkCount }, (_, index) => index), complete: false,
    };
  });
  uploadExportInputChunk.mockImplementation(async (sessionId, index, encoded) => {
    expect(sessionId).toBe("export-input");
    const bytes = Buffer.from(encoded, "base64");
    expect(bytes.length).toBeLessThanOrEqual(chunkSizeBytes);
    chunks[index] = bytes;
    return { index, sizeBytes: bytes.length, sha256: digest };
  });
  return () => {
    expect(finalizeExportInput).toHaveBeenCalledWith("export-input");
    expect(createExport).not.toHaveBeenCalled();
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    expect(createExportInput).toHaveBeenCalledWith({ sizeBytes: Buffer.concat(chunks).length, sha256: digest });
    expect([...fileSystem.__files.keys()].some((uri) => uri.includes("household-transfer-exports"))).toBe(false);
    return input;
  };
}

function importStatus(sessionId: string, missingChunkIndexes: number[] = [], sizeBytes = 3) {
  const chunkSizeBytes = Math.min(512 * 1024, Math.max(1, sizeBytes));
  const chunkCount = Math.ceil(sizeBytes / chunkSizeBytes);
  const missing = new Set(missingChunkIndexes);
  return {
    sessionId,
    direction: "import" as const,
    sizeBytes,
    sha256: digest,
    chunkSizeBytes,
    chunkCount,
    expiresAt: "2026-11-27T00:00:00.000Z",
    receivedChunkIndexes: Array.from({ length: chunkCount }, (_, index) => index)
      .filter((index) => !missing.has(index)),
    missingChunkIndexes,
    complete: missingChunkIndexes.length === 0,
  };
}

function retainedAttempt(sessionId = "import-existing"): HouseholdTransferImportAttempt & { sessionId: string } {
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
  kind: "receipt_native_create" | "receipt_draft_create" | "receipt_recovery_photo_upload" | "receipt_manual_intake_recover",
  bytesBase64: string,
) {
  const bytes = Buffer.from(bytesBase64, "base64");
  if (bytes.toString("base64") !== bytesBase64) throw new Error("Test media must use canonical base64");
  return {
    operationId,
    kind,
    sha256: digest,
    sizeBytes: bytes.length,
    bytesBase64,
  };
}

function installPendingMediaArchive<T extends HouseholdTransferImportAttempt>(
  attempt: T,
  mediaObjects: ReturnType<typeof mediaObject>[],
  encodedOverrides: string[] = [],
): { attempt: T; pendingMedia: HouseholdTransferPendingMediaDescriptor[] } {
  let archiveText = "{\"metadata\":{\"label\":\"München 🥨\"},\"pendingMedia\":{\"objects\":[";
  const pendingMedia = mediaObjects.map((media, index) => {
    if (index > 0) archiveText += ",";
    archiveText += "{\"bytesBase64\":\"";
    const bytes = Buffer.from(media.bytesBase64, "base64");
    const encoded = encodedOverrides[index] ?? Buffer.from(bytes).toString("base64");
    const start = Buffer.byteLength(archiveText, "utf8");
    archiveText += encoded;
    const end = Buffer.byteLength(archiveText, "utf8");
    archiveText += "\"}";
    return {
      operationId: media.operationId,
      kind: media.kind,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
      archiveRange: { start, end },
    };
  });
  archiveText += "]}}";
  const archiveBytes = Buffer.from(archiveText, "utf8");
  fileSystem.__files.set(attempt.fileUri, archiveBytes);
  return {
    attempt: { ...attempt, sizeBytes: archiveBytes.length },
    pendingMedia,
  };
}

beforeEach(() => {
  activateMobileRequestIdentity(identity);
  fileSystem.__files.clear();
  fileSystem.__deletedUris.length = 0;
  fileSystem.__stats.maxWriteLength = 0;
  fileSystem.__stats.maxReadLength = 0;
  fileSystem.__stats.readCount = 0;
  (NativeModules as Record<string, unknown>).HouseholdTransferFileWriter = {
    writeChunk: jest.fn(async (uri: string, bytesBase64: string, append: boolean) => {
      const bytes = Uint8Array.from(globalThis.Buffer.from(bytesBase64, "base64"));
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

afterEach(() => clearMobileRequestIdentity());

test("a session switch in the directory picker stops export before submitting pending work", async () => {
  pickDirectory.mockImplementationOnce(async () => {
    activateMobileRequestIdentity({ ...identity });
    return new ExpoFileSystem.Directory("file:///exports");
  });
  await expect(exportHouseholdTransferArchive(transferPendingState().operations)).rejects.toThrow(/session changed/);
  expect(createExport).not.toHaveBeenCalled();
});

test("logout while downloading a chunk removes the incomplete output", async () => {
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  createExport.mockResolvedValueOnce({ ...importStatus("export-one"), direction: "export" });
  fetchExportChunk.mockImplementationOnce(async () => {
    clearMobileRequestIdentity();
    return { index: 0, sizeBytes: 3, sha256: digest, bytesBase64: "AQID" };
  });
  await expect(exportHouseholdTransferArchive()).rejects.toThrow(/session changed/);
  expect(fileSystem.__files.size).toBe(0);
});

test.each(["expired", "upload", "finalize"])("import stops at %s on account change and keeps the archive", async stage => {
  const attempt = retainedAttempt();
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  const change = jest.fn(async () => {});
  const restore = jest.fn(async () => {});
  const switchSession = () => activateMobileRequestIdentity({ kind: "legacy", access: { ...account, householdId: "other" } });
  fetchImport.mockImplementationOnce(async () => {
    if (stage === "expired") {
      switchSession();
      throw new ApiRequestError("Expired", 404);
    }
    return importStatus(attempt.sessionId, stage === "upload" ? [0] : []);
  });
  if (stage === "upload") uploadImportChunk.mockImplementationOnce(async () => {
    switchSession();
    return { index: 0, sizeBytes: 3, sha256: digest };
  });
  if (stage === "finalize") finalizeImport.mockImplementationOnce(async () => {
    switchSession();
    return { insertedRecords: 1, existingRecords: 0, pendingState: transferPendingState() };
  });
  await expect(importHouseholdTransferArchive(attempt, change, restore)).rejects.toThrow(/session changed/);
  expect(createImport).not.toHaveBeenCalled();
  if (stage !== "finalize") expect(finalizeImport).not.toHaveBeenCalled();
  expect(change).not.toHaveBeenCalled();
  expect(restore).not.toHaveBeenCalled();
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);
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

test("export reports a folder picker failure and allows a new selection", async () => {
  const failure = new Error("Storage provider unavailable");
  pickDirectory.mockRejectedValueOnce(failure);
  pickDirectory.mockRejectedValueOnce(new Error("The file picker was cancelled by the user"));

  await expect(exportHouseholdTransferArchive()).rejects.toBe(failure);
  await expect(exportHouseholdTransferArchive()).resolves.toBeNull();
  expect(pickDirectory).toHaveBeenCalledTimes(2);
  expect(createExport).not.toHaveBeenCalled();
  expect(createExportInput).not.toHaveBeenCalled();
});

test.each([
  { direction: "import" as const },
  { sessionId: "" },
  { sizeBytes: 0 },
  { sizeBytes: 128 * 1024 * 1024 + 1 },
  { sha256: "invalid" },
  { chunkSizeBytes: 0 },
  { chunkSizeBytes: 512 * 1024 + 1 },
  { chunkCount: 2 },
])("export rejects invalid session metadata before creating an output file (%j)", async (overrides) => {
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  createExport.mockResolvedValueOnce({
    sessionId: "export-invalid", direction: "export", sizeBytes: 3, sha256: digest,
    chunkSizeBytes: 3, chunkCount: 1, expiresAt: "2026-11-27T00:00:00.000Z",
    ...overrides,
  });
  await expect(exportHouseholdTransferArchive()).rejects.toThrow("Transfer export session has invalid chunk metadata");
  expect(fetchExportChunk).not.toHaveBeenCalled();
  expect(fileSystem.__files.size).toBe(0);
});

test("export writes Android SAF content URIs without opening them as files", async () => {
  const directoryUri = "content://com.android.externalstorage.documents/tree/primary%3AGrocehouseTransferQA";
  const writer = NativeModules.HouseholdTransferFileWriter as {
    writeChunk: jest.Mock;
  };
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
    .mockResolvedValueOnce({ index: 0, sizeBytes: 2, sha256: digest, bytesBase64: "AQI=" })
    .mockResolvedValueOnce({ index: 1, sizeBytes: 2, sha256: digest, bytesBase64: "AwQ=" });

  const result = await exportHouseholdTransferArchive();

  expect(pickDirectory).toHaveBeenCalledTimes(1);
  expect(writer.writeChunk.mock.calls).toEqual([
    [expect.stringMatching(/^content:\/\//), "AQI=", false],
    [expect.stringMatching(/^content:\/\//), "AwQ=", true],
  ]);
  expect(result).toEqual(expect.objectContaining({ sizeBytes: 4, sha256: digest }));
  expect(Array.from(fileSystem.__files.get(result?.fileUri ?? "") ?? [])).toEqual([1, 2, 3, 4]);
});

test("export embeds retained receipt and recovery media for transferable pending work", async () => {
  const stagedInput = prepareStagedExport();
  const pendingState = mediaTransferPendingState();
  const receiptUri = JSON.parse(pendingState.operations[0]!.payloadJson).uri as string;
  const recoveryUri = JSON.parse(pendingState.operations[1]!.payloadJson).uri as string;
  fileSystem.__files.set(receiptUri, Uint8Array.from([7, 8]));
  fileSystem.__files.set(recoveryUri, Uint8Array.from([9, 10, 11]));
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  finalizeExportInput.mockResolvedValueOnce({
    sessionId: "export-media",
    direction: "export",
    sizeBytes: 1,
    sha256: digest,
    chunkSizeBytes: 1,
    chunkCount: 1,
    expiresAt: "2026-11-27T00:00:00.000Z",
  });
  fetchExportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 1, sha256: digest, bytesBase64: "DA==" });

  await expect(exportHouseholdTransferArchive(pendingState.operations)).resolves.toEqual(
    expect.objectContaining({ sizeBytes: 1, sha256: digest }),
  );

  expect(stagedInput()).toEqual({
    pendingOperations: pendingState.operations,
    pendingMedia: { objects: [
      {
        operationId: "transfer-receipt-0001",
        kind: "receipt_draft_create",
        sha256: digest,
        sizeBytes: 2,
        bytesBase64: Buffer.from([7, 8]).toString("base64"),
      },
      {
        operationId: "transfer-recovery-0001",
        kind: "receipt_recovery_photo_upload",
        sha256: digest,
        sizeBytes: 3,
        bytesBase64: Buffer.from([9, 10, 11]).toString("base64"),
      },
    ] },
  });
});

test("export reads pending media in bounded chunks and preserves base64 across chunk boundaries", async () => {
  const stagedInput = prepareStagedExport();
  const pendingState = mediaTransferPendingState();
  const operation = pendingState.operations[0]!;
  const receiptUri = JSON.parse(operation.payloadJson).uri as string;
  const media = Uint8Array.from({ length: 512 * 1024 + 2 }, (_, index) => index % 251);
  fileSystem.__files.set(receiptUri, media);
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  finalizeExportInput.mockResolvedValueOnce({
    sessionId: "export-large-media",
    direction: "export",
    sizeBytes: 1,
    sha256: digest,
    chunkSizeBytes: 1,
    chunkCount: 1,
    expiresAt: "2026-11-27T00:00:00.000Z",
  });
  fetchExportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 1, sha256: digest, bytesBase64: "DA==" });

  await exportHouseholdTransferArchive([operation]);

  expect(stagedInput()).toEqual({
    pendingOperations: [operation],
    pendingMedia: { objects: [{
      operationId: operation.operationId,
      kind: operation.kind,
      sha256: digest,
      sizeBytes: media.length,
      bytesBase64: Buffer.from(media).toString("base64"),
    }] },
  });
  expect(uploadExportInputChunk).toHaveBeenCalledTimes(2);
  expect(fileSystem.__stats.maxReadLength).toBeLessThanOrEqual(512 * 1024);
  expect(fileSystem.__stats.readCount).toBeGreaterThan(1);
});

test("export rejects missing retained pending media before creating a server transfer", async () => {
  const pendingState = mediaTransferPendingState();
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));

  await expect(exportHouseholdTransferArchive(pendingState.operations))
    .rejects.toThrow("Pending operation transfer-receipt-0001 retained media is unavailable");

  expect(createExport).not.toHaveBeenCalled();
  expect(createExportInput).not.toHaveBeenCalled();
});

test("failed pending export upload cleans its temporary input and preserves original media", async () => {
  prepareStagedExport();
  const operation = mediaTransferPendingState().operations[0]!;
  const uri = JSON.parse(operation.payloadJson).uri as string;
  const bytes = Uint8Array.from([7, 8, 9]);
  fileSystem.__files.set(uri, bytes);
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  uploadExportInputChunk.mockRejectedValueOnce(new Error("offline"));

  await expect(exportHouseholdTransferArchive([operation])).rejects.toThrow("offline");
  expect(finalizeExportInput).not.toHaveBeenCalled();
  expect(fileSystem.__files.get(uri)).toEqual(bytes);
  expect([...fileSystem.__files.keys()].some((candidate) => candidate.includes("household-transfer-exports"))).toBe(false);
});

test("a size rejection releases the stale export snapshot while keeping the pending photo", async () => {
  const checkStaged = prepareStagedExport();
  const operation = mediaTransferPendingState().operations[0]!;
  const uri = JSON.parse(operation.payloadJson).uri as string;
  const bytes = Uint8Array.from([7, 8, 9]);
  fileSystem.__files.set(uri, bytes);
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  const onAttemptChange = jest.fn(async (_attempt: HouseholdTransferImportAttempt | null) => {});
  const rejected = new ApiRequestError("This backup exceeds the 128 MiB transfer limit.", 413);
  finalizeExportInput.mockRejectedValueOnce(rejected);

  await expect(exportHouseholdTransferArchive([operation], { previousAttempt: null, onAttemptChange }))
    .rejects.toBe(rejected);
  expect(onAttemptChange).toHaveBeenLastCalledWith(null);
  expect(checkStaged().pendingOperations).toEqual([operation]);
  expect(fileSystem.__files.get(uri)).toEqual(bytes);
  expect(fetchExportChunk).not.toHaveBeenCalled();
});

test("interrupted media export resumes retained input and skips already uploaded chunks", async () => {
  prepareStagedExport();
  const operation = mediaTransferPendingState().operations[0]!;
  const uri = JSON.parse(operation.payloadJson).uri as string;
  fileSystem.__files.set(uri, Uint8Array.from([7, 8, 9]));
  let saved: HouseholdTransferImportAttempt | null = null;
  const onAttemptChange = async (attempt: HouseholdTransferImportAttempt | null) => { saved = attempt; };
  pickDirectory.mockResolvedValue(new ExpoFileSystem.Directory("file:///exports"));
  uploadExportInputChunk.mockRejectedValueOnce(new Error("upload response lost"));
  await expect(exportHouseholdTransferArchive([operation], { previousAttempt: null, onAttemptChange }))
    .rejects.toThrow("upload response lost");
  const retained = saved as HouseholdTransferImportAttempt | null;
  expect(retained?.sessionId).toBe("export-input");
  expect(fileSystem.__files.has(retained!.fileUri)).toBe(true);
  fetchExportInput.mockResolvedValueOnce(importStatus("export-input", [], retained!.sizeBytes));
  finalizeExportInput.mockResolvedValueOnce({
    sessionId: "export-media", direction: "export", sizeBytes: 1, sha256: digest,
    chunkSizeBytes: 1, chunkCount: 1, expiresAt: "2026-11-27T00:00:00.000Z",
  });
  fetchExportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 1, sha256: digest, bytesBase64: "DA==" });
  await expect(exportHouseholdTransferArchive([], { previousAttempt: retained, onAttemptChange }))
    .resolves.toEqual(expect.objectContaining({ sizeBytes: 1 }));
  expect(fetchExportInput).toHaveBeenCalledWith("export-input");
  expect(createExportInput).toHaveBeenCalledTimes(1);
  expect(uploadExportInputChunk).toHaveBeenCalledTimes(1);
  expect(saved).toBeNull();
  expect(fileSystem.__files.has(retained!.fileUri)).toBe(false);
  expect(fileSystem.__files.has(uri)).toBe(true);
});

test("staged export retains its input across session creation, finalization and download failures", async () => {
  const operation = mediaTransferPendingState().operations[0]!;
  const uri = JSON.parse(operation.payloadJson).uri as string;
  fileSystem.__files.set(uri, Uint8Array.from([7, 8, 9]));
  const onAttemptChange = jest.fn(async (_attempt: HouseholdTransferImportAttempt | null) => {});
  pickDirectory.mockResolvedValue(new ExpoFileSystem.Directory("file:///exports"));
  createExportInput.mockRejectedValueOnce(new Error("session response lost"));
  await expect(exportHouseholdTransferArchive([operation], { previousAttempt: null, onAttemptChange }))
    .rejects.toThrow("session response lost");
  const attempt = onAttemptChange.mock.calls[0]![0]!;
  expect(attempt.sessionId).toBeNull();
  const original = fileSystem.__files.get(attempt.fileUri)!.slice();
  const missing = importStatus("recreated-input", [0], attempt.sizeBytes);
  createExportInput.mockResolvedValueOnce(missing);
  uploadExportInputChunk.mockImplementationOnce(async (_sessionId, index, encoded) => ({
    index, sizeBytes: Buffer.from(encoded, "base64").length, sha256: digest,
  }));
  finalizeExportInput.mockRejectedValueOnce(new Error("finalization response lost"));
  await expect(exportHouseholdTransferArchive([], { previousAttempt: attempt, onAttemptChange }))
    .rejects.toThrow("finalization response lost");
  const resumed = onAttemptChange.mock.calls[1]![0]!;
  expect(resumed).toEqual({ ...attempt, sessionId: "recreated-input" });
  expect(uploadExportInputChunk).toHaveBeenCalledWith("recreated-input", 0, Buffer.from(original).toString("base64"));
  const descriptor = {
    sessionId: "stable-export", direction: "export" as const, sizeBytes: 1, sha256: digest,
    chunkSizeBytes: 1, chunkCount: 1, expiresAt: "2026-11-27T00:00:00.000Z",
  };
  fetchExportInput.mockResolvedValue(importStatus("recreated-input", [], attempt.sizeBytes));
  finalizeExportInput.mockResolvedValue(descriptor);
  fetchExportChunk.mockRejectedValueOnce(new Error("download failed"));
  await expect(exportHouseholdTransferArchive([], { previousAttempt: resumed, onAttemptChange }))
    .rejects.toThrow("download failed");
  expect(fileSystem.__files.get(attempt.fileUri)).toEqual(original);
  expect([...fileSystem.__files.keys()].filter((key) => key.startsWith("file:///exports/"))).toEqual([]);
  fetchExportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 1, sha256: digest, bytesBase64: "DA==" });
  await expect(exportHouseholdTransferArchive([], { previousAttempt: resumed, onAttemptChange }))
    .resolves.toEqual(expect.objectContaining({ sizeBytes: 1 }));
  expect(finalizeExportInput.mock.calls).toEqual([["recreated-input"], ["recreated-input"], ["recreated-input"]]);
  expect(onAttemptChange).toHaveBeenLastCalledWith(null);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(false);
  expect(fileSystem.__files.has(uri)).toBe(true);
});

test("expired staged export session is recreated from the same retained input", async () => {
  const attempt = { ...retainedAttempt("expired-export"), fileUri: "file:///documents/household-transfer-exports/retained.json" };
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  fetchExportInput.mockRejectedValueOnce(new ApiRequestError("missing", 404));
  createExportInput.mockResolvedValueOnce(importStatus("replacement-export", [0]));
  uploadExportInputChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 3, sha256: digest });
  finalizeExportInput.mockRejectedValueOnce(new Error("offline"));
  const onAttemptChange = jest.fn(async (_attempt: HouseholdTransferImportAttempt | null) => {});
  await expect(exportHouseholdTransferArchive([], { previousAttempt: attempt, onAttemptChange })).rejects.toThrow("offline");
  expect(createExportInput).toHaveBeenCalledWith({ sizeBytes: 3, sha256: digest });
  expect(onAttemptChange).toHaveBeenCalledWith({ ...attempt, sessionId: "replacement-export" });
  expect(uploadExportInputChunk).toHaveBeenCalledWith("replacement-export", 0, "AQID");
  expect(fileSystem.__files.get(attempt.fileUri)).toEqual(Uint8Array.from([1, 2, 3]));
});

test("export input persistence failure prevents server session creation and cleans the private file", async () => {
  const operation = mediaTransferPendingState().operations[0]!;
  const uri = JSON.parse(operation.payloadJson).uri as string;
  fileSystem.__files.set(uri, Uint8Array.from([7, 8, 9]));
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  const onAttemptChange = jest.fn(async () => { throw new Error("SQLite unavailable"); });
  await expect(exportHouseholdTransferArchive([operation], { previousAttempt: null, onAttemptChange })).rejects.toThrow("SQLite unavailable");
  expect(createExportInput).not.toHaveBeenCalled();
  expect([...fileSystem.__files.keys()]).toEqual([uri]);
});

test("a new login cannot recreate another session's expired export input", async () => {
  const attempt = { ...retainedAttempt("expired-export"), fileUri: "file:///documents/household-transfer-exports/old.json" };
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  fetchExportInput.mockImplementationOnce(async () => {
    activateMobileRequestIdentity({ ...identity });
    throw new ApiRequestError("Expired", 404);
  });
  const onAttemptChange = jest.fn(async () => {});
  await expect(exportHouseholdTransferArchive([], { previousAttempt: attempt, onAttemptChange }))
    .rejects.toThrow(/session changed/);
  expect(createExportInput).not.toHaveBeenCalled();
  expect(onAttemptChange).not.toHaveBeenCalled();
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);
});

test("missing retained export input clears its attempt before contacting the server", async () => {
  const attempt = { ...retainedAttempt("missing-export"), fileUri: "file:///documents/household-transfer-exports/retained.json" };
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  const onAttemptChange = jest.fn(async () => {});
  await expect(exportHouseholdTransferArchive([], { previousAttempt: attempt, onAttemptChange }))
    .rejects.toThrow("retained export input is unavailable");
  expect(onAttemptChange).toHaveBeenCalledWith(null);
  expect(fetchExportInput).not.toHaveBeenCalled();
  expect(createExportInput).not.toHaveBeenCalled();
});

test("pending manual purchase transfers its exact evidence without requiring receipt media", async () => {
  const sessionId = "manual-purchase-transfer";
  const payloadJson = JSON.stringify({
    evidence: {
      lines: [{ label: "Apples", paidMinor: 299, quantity: { unit: "kg", value: 0.75 } }],
      printedTotalMinor: 299,
      purchasedAt: "2026-11-26T01:10:00.000Z",
      storeName: "Market",
    },
    sessionId,
  });
  const pendingState = {
    ...transferPendingState(),
    operations: [{
      ...transferPendingState().operations[0]!,
      operationId: `receipt-manual:${sessionId}`,
      kind: "receipt_manual_draft_create",
      payloadJson,
      payloadHash: pendingPayloadDigest(payloadJson),
    }],
  };
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  createExport.mockResolvedValueOnce({
    sessionId: "export-manual-purchase",
    direction: "export",
    sizeBytes: 3,
    sha256: digest,
    chunkSizeBytes: 3,
    chunkCount: 1,
    expiresAt: "2026-11-27T00:00:00.000Z",
  });
  fetchExportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 3, sha256: digest, bytesBase64: "AQID" });
  const archive = await exportHouseholdTransferArchive(pendingState.operations);
  expect(createExport).toHaveBeenCalledWith({ pendingOperations: pendingState.operations, pendingMedia: [] });
  expect(createExportInput).not.toHaveBeenCalled();
  expect(archive?.sizeBytes).toBe(3);

  const attempt = retainedAttempt("import-manual-purchase");
  fileSystem.__files.set(attempt.fileUri, fileSystem.__files.get(archive!.fileUri)!);
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId));
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 1, existingRecords: 0, pendingState, pendingMedia: [] });
  const restore = jest.fn(async () => {});
  await importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restore);
  expect(restore).toHaveBeenCalledWith(pendingState);
  expect([...fileSystem.__files.keys()].some(uri => uri.includes("receipt-sources"))).toBe(false);
});

test.each([
  ["receipt_manual_intake_recover", false],
  ["receipt_manual_intake_recover", true],
  ["receipt_native_create", true],
] as const)(
  "%s transfers its evidence and retained source (native OCR: %s)", async (kind, native) => {
  const stagedInput = prepareStagedExport();
  const sessionId = "receipt-session-transfer";
  const sourceHash = createHash("sha256").update(Buffer.from([7, 8, 9])).digest("hex");
  // The staged archive uses the harness digest. Its nested receipt has real bytes.
  jest.mocked(createSha256Digest)
    .mockReturnValueOnce({ update: jest.fn(), hex: () => digest })
    .mockReturnValueOnce({ update: jest.fn(), hex: () => sourceHash });
  const operationId = kind === "receipt_native_create" ? `receipt-draft:${sessionId}` : `receipt-manual-recovery:${sessionId}`;
  const uri = "file:///documents/receipt-sources/manual-recovery-source.jpg";
  const evidence = {
    lines: [{ label: "Apple", paidMinor: 199, quantity: { unit: "piece", value: 1 } }],
    printedTotalMinor: 199,
    purchasedAt: "2026-11-26T01:10:00.000Z",
    storeName: "Market",
  };
  const payload = {
    originalName: "receipt.jpg", sessionId, uri,
    ...(kind === "receipt_manual_intake_recover" ? { evidence } : {}),
    ...(native ? { nativeSubmission: createNativeReceiptSubmission({
      intakeId: sessionId, purchaseDay: "2026-11-26", sourceSha256: sourceHash,
      sourceSizeBytes: 3, sourceContentType: "image/jpeg",
      native: {
        engine: "mlkit-latin-bundled", imageWidth: 100, imageHeight: 100,
        rotationDegrees: 0, coordinateSystem: "mlkit-image-pixels",
        lines: [{ id: "one", text: "Apple", confidence: 0, corners: null,
          bounds: { left: 0, top: 10, right: 40, bottom: 20 }, elements: [] }],
      },
    }) } : {}),
  };
  const { payloadJson } = serializeOutboxPayload(payload);
  const pendingState = {
    ...transferPendingState(),
    operations: [{
      ...transferPendingState().operations[0]!,
      operationId,
      kind,
      payloadJson,
      payloadHash: pendingPayloadDigest(payloadJson),
    }],
  };
  const media = { ...mediaObject(operationId, kind, "BwgJ"), sha256: sourceHash };
  fileSystem.__files.set(uri, Uint8Array.from([7, 8, 9]));
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  finalizeExportInput.mockResolvedValueOnce({
    sessionId: "export-manual-recovery",
    direction: "export",
    sizeBytes: 1,
    sha256: digest,
    chunkSizeBytes: 1,
    chunkCount: 1,
    expiresAt: "2026-11-27T00:00:00.000Z",
  });
  fetchExportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 1, sha256: digest, bytesBase64: "DA==" });
  await exportHouseholdTransferArchive(pendingState.operations);
  expect(stagedInput()).toEqual({ pendingOperations: pendingState.operations, pendingMedia: { objects: [media] } });

  const { attempt, pendingMedia } = installPendingMediaArchive(
    retainedAttempt("import-manual-recovery"),
    [media],
  );
  fileSystem.__files.delete(uri);
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 1, existingRecords: 2, pendingState, pendingMedia });
  const restore = jest.fn(async () => {});
  await importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restore);
  const destinationUri = `file:///documents/receipt-sources/transfer-${expectedFileId(operationId)}-${pendingMedia[0]!.sha256}.jpg`;
  const destinationPayloadJson = serializeOutboxPayload({ ...payload, uri: destinationUri }).payloadJson;
  expect(restore).toHaveBeenCalledWith({
    ...pendingState,
    operations: [{ ...pendingState.operations[0], payloadJson: destinationPayloadJson, payloadHash: pendingPayloadDigest(destinationPayloadJson) }],
  });
  expect(Array.from(fileSystem.__files.get(destinationUri) ?? [])).toEqual([7, 8, 9]);
  expect(fileSystem.__files.has(uri)).toBe(false);
});

test("new import retains its durable archive when session setup fails and resumes without picking again", async () => {
  const pickedUri = "file:///picker/household.json";
  fileSystem.__files.set(pickedUri, Uint8Array.from([1, 2, 3]));
  pickFile.mockResolvedValueOnce(new ExpoFileSystem.File(pickedUri));
  createImport.mockRejectedValueOnce(new Error("staging unavailable"));

  const onAttemptChange = jest.fn(async (_attempt: HouseholdTransferImportAttempt | null) => {});
  await expect(importHouseholdTransferArchive(null, onAttemptChange))
    .rejects.toThrow("staging unavailable");

  expect(pickFile).toHaveBeenCalledWith(undefined, "*/*");
  expect(fileSystem.__files.has(pickedUri)).toBe(true);
  const attempt = onAttemptChange.mock.calls[0]?.[0];
  if (!attempt) throw new Error("Import attempt was not persisted");
  expect(attempt.sessionId).toBeNull();
  expect(onAttemptChange.mock.invocationCallOrder[0]).toBeLessThan(createImport.mock.invocationCallOrder[0]!);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);
  expect(fileSystem.__deletedUris).toHaveLength(0);

  createImport.mockResolvedValueOnce(importStatus("recovered", [0]));
  uploadImportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 3, sha256: digest });
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 1, existingRecords: 0, legacyStocktakeEvidenceMissing: true });
  await expect(importHouseholdTransferArchive(attempt, onAttemptChange)).resolves.toEqual({
    insertedRecords: 1, existingRecords: 0, legacyStocktakeEvidenceMissing: true,
  });
  expect(pickFile).toHaveBeenCalledTimes(1);
  expect(fetchImport).not.toHaveBeenCalled();
  expect(onAttemptChange.mock.calls).toEqual([[attempt], [{ ...attempt, sessionId: "recovered" }], [null]]);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(false);
});

test("new import stops before contacting the server if attempt persistence fails", async () => {
  const pickedUri = "file:///picker/household.json";
  fileSystem.__files.set(pickedUri, Uint8Array.from([1, 2, 3]));
  pickFile.mockResolvedValueOnce(new ExpoFileSystem.File(pickedUri));
  const onAttemptChange = jest.fn(async (_attempt: HouseholdTransferImportAttempt | null) => {
    throw new Error("database unavailable");
  });

  await expect(importHouseholdTransferArchive(null, onAttemptChange)).rejects.toThrow("database unavailable");
  expect(createImport).not.toHaveBeenCalled();
  expect(fileSystem.__files.has(pickedUri)).toBe(true);
  expect(fileSystem.__deletedUris).toHaveLength(1);
});

test("content URI import is retained privately and can resume after interruption", async () => {
  const pickedUri = "content://downloads/household.json";
  fileSystem.__files.set(pickedUri, Uint8Array.from([1, 2, 3]));
  pickFile.mockResolvedValueOnce(new ExpoFileSystem.File(pickedUri));
  createImport.mockResolvedValueOnce(importStatus("import-content", [0]));
  uploadImportChunk.mockRejectedValueOnce(new Error("offline"));
  let persistedAttempt: HouseholdTransferImportAttempt | undefined;
  const onAttemptChange = jest.fn(async (attempt: HouseholdTransferImportAttempt | null) => {
    if (attempt) persistedAttempt = attempt;
  });

  await expect(importHouseholdTransferArchive(null, onAttemptChange)).rejects.toThrow("offline");

  if (!persistedAttempt) throw new Error("Import attempt was not persisted");
  const attempt = persistedAttempt;
  if (!attempt.sessionId) throw new Error("Import session was not persisted");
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
  expect(uploadImportChunk).toHaveBeenCalledWith(attempt.sessionId, 0, "AQID");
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

test("resumed import rejects a same-size retained archive change before contacting the server", async () => {
  const attempt = {
    ...retainedAttempt(),
    sha256: createHash("sha256").update(Uint8Array.from([1, 2, 3])).digest("hex"),
  };
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 4]));
  jest.mocked(createSha256Digest).mockImplementationOnce(() => {
    const hash = createHash("sha256");
    return {
      update(bytes: Uint8Array) {
        hash.update(bytes);
      },
      hex() {
        return hash.digest("hex");
      },
    };
  });
  const onAttemptChange = jest.fn(async () => {});

  await expect(importHouseholdTransferArchive(attempt, onAttemptChange))
    .rejects.toThrow("The retained transfer archive failed integrity validation");

  expect(onAttemptChange).toHaveBeenCalledWith(null);
  expect(fetchImport).not.toHaveBeenCalled();
  expect(uploadImportChunk).not.toHaveBeenCalled();
  expect(finalizeImport).not.toHaveBeenCalled();
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(false);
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

test("a resumed import cannot upload to a substituted staging session with the same digest", async () => {
  const attempt = retainedAttempt();
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport.mockResolvedValueOnce(importStatus("unrelated", [0]));
  const changed = jest.fn(async () => {});
  await expect(importHouseholdTransferArchive(attempt, changed)).rejects.toThrow(/session identity changed/);
  expect(uploadImportChunk).not.toHaveBeenCalled();
  expect(finalizeImport).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);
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

  expect(uploadImportChunk).toHaveBeenCalledWith(attempt.sessionId, 0, "AQID");
  expect(onAttemptChange).toHaveBeenLastCalledWith(null);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(false);
});

const malformedImportStatusCases: Array<[string, Record<string, unknown>]> = [
  ["non-positive chunk size", { chunkSizeBytes: 0 }],
  ["oversized chunk size", { chunkSizeBytes: 512 * 1024 + 1 }],
  ["inconsistent chunk count", { chunkCount: 2 }],
  ["out-of-range missing chunk", { missingChunkIndexes: [1] }],
  ["duplicate missing chunk", { missingChunkIndexes: [0, 0] }],
  ["overlapping received and missing chunks", { receivedChunkIndexes: [0] }],
  ["inconsistent completion flag", { complete: true }],
  ["missing received chunk list", { receivedChunkIndexes: null }],
  ["wrong transfer direction", { direction: "export" }],
];

test.each(malformedImportStatusCases)("rejects malformed import status metadata (%s)", async (_name, overrides) => {
  const attempt = retainedAttempt();
  fileSystem.__files.set(attempt.fileUri, Uint8Array.from([1, 2, 3]));
  fetchImport.mockResolvedValueOnce({
    ...importStatus(attempt.sessionId, [0]),
    ...overrides,
  } as ReturnType<typeof importStatus>);
  const onAttemptChange = jest.fn(async () => {});

  await expect(importHouseholdTransferArchive(attempt, onAttemptChange))
    .rejects.toThrow("Transfer import session has invalid chunk metadata");

  expect(uploadImportChunk).not.toHaveBeenCalled();
  expect(finalizeImport).not.toHaveBeenCalled();
  expect(onAttemptChange).not.toHaveBeenCalled();
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);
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

test("identical pending images imported by separate accounts have independent lifetimes", async () => {
  const objects = [
    mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg="),
    mediaObject("transfer-recovery-0001", "receipt_recovery_photo_upload", "CQoL"),
  ];
  async function restore(access: typeof account) {
    const { attempt, pendingMedia } = installPendingMediaArchive(retainedAttempt("same-input"), objects);
    const pendingState = { ...mediaTransferPendingState(), memberId: access.memberId };
    fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
    finalizeImport.mockResolvedValueOnce({ insertedRecords: 0, existingRecords: 0, pendingState, pendingMedia });
    const files: string[] = [];
    const current = { kind: "legacy" as const, access };
    activateMobileRequestIdentity(current);
    await importForAccount(current, attempt, async () => {}, async state => {
      for (const op of state.operations) files.push(JSON.parse(op.payloadJson).uri);
    });
    return files;
  }
  const first = await restore(account);
  expect(await restore(account)).toEqual(first);
  const peer = await restore({ ...account, memberId: "peer" });
  const other = await restore({ ...account, householdId: "other" });
  const ambiguous = await restore({ householdId: "home", memberId: "a:member-transfer" });
  expect(new Set([...first, ...peer, ...other, ...ambiguous]).size).toBe(8);
  releaseReceiptSource(first[0]!);
  releaseRecoveryPhotoSource(first[1]!);
  for (const uri of first) expect(fileSystem.__files.has(uri)).toBe(false);
  for (const uri of [...peer, ...other, ...ambiguous]) expect(fileSystem.__files.has(uri)).toBe(true);
});

test("a transfer for another member stops before extracting media or clearing the attempt", async () => {
  const { attempt, pendingMedia } = installPendingMediaArchive(retainedAttempt("wrong-member"), [
    mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg="),
    mediaObject("transfer-recovery-0001", "receipt_recovery_photo_upload", "CQoL"),
  ]);
  const pendingState = { ...mediaTransferPendingState(), memberId: "other-member" };
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 0, existingRecords: 0, pendingState, pendingMedia });
  const restore = jest.fn(async () => {});
  const changed = jest.fn(async () => {});
  await expect(importHouseholdTransferArchive(attempt, changed, restore)).rejects.toThrow("another member");
  expect(restore).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
  expect([...fileSystem.__files.keys()]).toEqual([attempt.fileUri]);
  expect(fileSystem.__deletedUris).toEqual([]);
});

test("media-backed pending import materializes destination files and rewrites canonical payload identity", async () => {
  const mediaObjects = [
    mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg="),
    mediaObject("transfer-recovery-0001", "receipt_recovery_photo_upload", "CQoL"),
  ];
  const { attempt, pendingMedia } = installPendingMediaArchive(retainedAttempt("import-pending-media"), mediaObjects);
  const pendingState = mediaTransferPendingState();
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
  finalizeImport.mockResolvedValueOnce({
    insertedRecords: 1,
    existingRecords: 2,
    pendingState,
    pendingMedia,
  });
  const restored: unknown[] = [];
  const restorePendingState = jest.fn(async (state) => {
    restored.push(state);
  });

  await expect(importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restorePendingState)).resolves.toEqual({
    insertedRecords: 1,
    existingRecords: 2,
  });

  const receiptUri = `file:///documents/receipt-sources/transfer-${expectedFileId("transfer-receipt-0001")}-${pendingMedia[0]!.sha256}.jpg`;
  const recoveryUri = `file:///documents/receipt-recovery-media/transfer-${expectedFileId("transfer-recovery-0001")}-${pendingMedia[1]!.sha256}.jpg`;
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

test("media-backed manual intake recovery restores its source into receipt storage", async () => {
  const media = mediaObject("receipt-manual-recovery:receipt-session-manual-recovery-transfer", "receipt_manual_intake_recover", "DA0=");
  const { attempt, pendingMedia } = installPendingMediaArchive(retainedAttempt("import-manual-recovery-media"), [media]);
  const sessionId = "receipt-session-manual-recovery-transfer";
  const operationId = `receipt-manual-recovery:${sessionId}`;
  const payload = {
    sessionId,
    uri: "file:///documents/receipt-sources/source-manual-recovery.jpg",
    originalName: "manual-recovery.jpg",
    evidence: {
      storeName: "Transfer Market",
      purchasedAt: "2026-11-26T01:10:00.000Z",
      printedTotalMinor: 200,
      lines: [{ label: "Apples", quantity: { value: 1, unit: "piece" }, paidMinor: 200 }],
    },
  };
  const payloadJson = JSON.stringify(payload);
  const pendingState = {
    content: "mobile_outbox_v1" as const,
    memberId: "member-transfer",
    operations: [{
      operationId,
      kind: "receipt_manual_intake_recover",
      payloadJson,
      payloadHash: pendingPayloadDigest(payloadJson),
      eventAt: "2026-11-26T01:10:00.000Z",
      state: "pending" as const,
      attempts: 0,
      lastError: null,
      createdAt: "2026-11-26T01:10:00.000Z",
    }],
  };
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 0, existingRecords: 0, pendingState, pendingMedia });
  const restored: unknown[] = [];

  await expect(importHouseholdTransferArchive(attempt, jest.fn(async () => {}), async (state) => {
    restored.push(state);
  })).resolves.toEqual({ insertedRecords: 0, existingRecords: 0 });

  const restoredOperation = (restored[0] as { operations: Array<{ operationId: string; payloadJson: string; payloadHash: string }> }).operations[0]!;
  const restoredPayload = JSON.parse(restoredOperation.payloadJson);
  const expectedUri = `file:///documents/receipt-sources/transfer-${expectedFileId(operationId)}-${pendingMedia[0]!.sha256}.jpg`;
  expect(restoredOperation.operationId).toBe(operationId);
  expect(restoredPayload).toEqual({ ...payload, uri: expectedUri });
  expect(restoredOperation.payloadHash).toBe(pendingPayloadDigest(restoredOperation.payloadJson));
  expect(Array.from(fileSystem.__files.get(expectedUri) ?? [])).toEqual([12, 13]);
});

test("pending media integrity failure leaves the import retained and does not restore local work", async () => {
  const media = mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg=");
  const { attempt, pendingMedia } = installPendingMediaArchive(retainedAttempt("import-pending-media-integrity"), [media]);
  const pendingState = mediaTransferPendingState();
  pendingMedia[0] = { ...pendingMedia[0]!, sha256: "b".repeat(64) };
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
  finalizeImport.mockResolvedValueOnce({
    insertedRecords: 0,
    existingRecords: 0,
    pendingState: { ...pendingState, operations: [pendingState.operations[0]!] },
    pendingMedia,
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

test.each([65_539, 600_002])("pending media (%i bytes) is restored from bounded base64 slices", async (sizeBytes) => {
  const bytes = Array.from({ length: sizeBytes }, (_, index) => index % 256);
  const media = mediaObject("transfer-receipt-0001", "receipt_draft_create", Buffer.from(bytes).toString("base64"));
  const { attempt, pendingMedia } = installPendingMediaArchive(retainedAttempt("import-large-pending-media"), [media]);
  const pendingState = mediaTransferPendingState();
  pendingState.operations = [pendingState.operations[0]!];
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
  finalizeImport.mockResolvedValueOnce({
    insertedRecords: 0,
    existingRecords: 0,
    pendingState,
    pendingMedia,
  });

  await expect(importHouseholdTransferArchive(attempt, jest.fn(async () => {}), jest.fn(async () => {})))
    .resolves.toEqual({ insertedRecords: 0, existingRecords: 0 });

  const destinationUri = `file:///documents/receipt-sources/transfer-${expectedFileId("transfer-receipt-0001")}-${pendingMedia[0]!.sha256}.jpg`;
  expect(Array.from(fileSystem.__files.get(destinationUri) ?? [])).toEqual(bytes);
  expect(fileSystem.__stats.maxWriteLength).toBeLessThanOrEqual(12 * 1024);
});

test("media-backed restore failure removes materialized files and retry rematerializes deterministically", async () => {
  const { attempt, pendingMedia } = installPendingMediaArchive(
    retainedAttempt("import-pending-media-retry"),
    [mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg=")],
  );
  const pendingState = mediaTransferPendingState();
  const receiptState = { ...pendingState, operations: [pendingState.operations[0]!] };
  const receiptUri = `file:///documents/receipt-sources/transfer-${expectedFileId("transfer-receipt-0001")}-${pendingMedia[0]!.sha256}.jpg`;
  fetchImport
    .mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes))
    .mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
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

test("failed restore preserves valid receipt media that already existed on the destination", async () => {
  const mediaObjects = [
    mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg="),
    mediaObject("transfer-recovery-0001", "receipt_recovery_photo_upload", "CQoL"),
  ];
  const { attempt, pendingMedia } = installPendingMediaArchive(retainedAttempt("import-existing-pending-media"), mediaObjects);
  const pendingState = mediaTransferPendingState();
  const receiptUri = `file:///documents/receipt-sources/transfer-${expectedFileId("transfer-receipt-0001")}-${pendingMedia[0]!.sha256}.jpg`;
  const recoveryUri = `file:///documents/receipt-recovery-media/transfer-${expectedFileId("transfer-recovery-0001")}-${pendingMedia[1]!.sha256}.jpg`;
  fileSystem.__files.set(receiptUri, Uint8Array.from([7, 8]));
  fileSystem.__files.set(recoveryUri, Uint8Array.from([9, 10, 11]));
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
  finalizeImport.mockResolvedValueOnce({
    insertedRecords: 0,
    existingRecords: 0,
    pendingState,
    pendingMedia,
  });

  await expect(importHouseholdTransferArchive(attempt, jest.fn(async () => {}), async () => {
    throw new Error("local restore failed");
  })).rejects.toThrow("local restore failed");

  expect(Array.from(fileSystem.__files.get(receiptUri) ?? [])).toEqual([7, 8]);
  expect(Array.from(fileSystem.__files.get(recoveryUri) ?? [])).toEqual([9, 10, 11]);
});

test("partial media materialization failure removes files created earlier in the same import", async () => {
  const mediaObjects = [
    mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg="),
    mediaObject("transfer-recovery-0001", "receipt_recovery_photo_upload", "CQoL"),
  ];
  const { attempt, pendingMedia } = installPendingMediaArchive(retainedAttempt("import-partial-media-materialization"), mediaObjects);
  const pendingState = mediaTransferPendingState();
  const receiptUri = `file:///documents/receipt-sources/transfer-${expectedFileId("transfer-receipt-0001")}-${pendingMedia[0]!.sha256}.jpg`;
  fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
  finalizeImport.mockResolvedValueOnce({ insertedRecords: 0, existingRecords: 0, pendingState, pendingMedia });
  const originalMove = ExpoFileSystem.File.prototype.move;
  const move = jest.spyOn(ExpoFileSystem.File.prototype, "move").mockImplementation(
    function (this: unknown, destination) {
      if (destination.uri.includes("receipt-recovery-media/")) throw new Error("recovery media move failed");
      Reflect.apply(originalMove, this, [destination]);
    },
  );
  const restorePendingState = jest.fn(async () => {});

  try {
    await expect(importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restorePendingState))
      .rejects.toThrow("recovery media move failed");
  } finally {
    move.mockRestore();
  }

  expect(fileSystem.__files.has(receiptUri)).toBe(false);
  expect([...fileSystem.__files.keys()].some((uri) => uri.includes("receipt-recovery-media/transfer-"))).toBe(false);
  expect(fileSystem.__files.has(attempt.fileUri)).toBe(true);
  expect(restorePendingState).not.toHaveBeenCalled();
});

test("duplicate and unreferenced pending media are rejected before local restore", async () => {
  const pendingState = mediaTransferPendingState();
  const receiptState = { ...pendingState, operations: [pendingState.operations[0]!] };
  const receiptMedia = mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg=");

  for (const [sessionId, pendingMedia, expectedMessage] of [
    ["import-pending-media-duplicate", [receiptMedia, receiptMedia], "is duplicated"],
    [
      "import-pending-media-unreferenced",
      [receiptMedia, mediaObject("other-operation", "receipt_draft_create", "CQo=")],
      "unreferenced pending media",
    ],
  ] as const) {
    const { attempt, pendingMedia: descriptors } = installPendingMediaArchive(retainedAttempt(sessionId), [...pendingMedia]);
    fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
    finalizeImport.mockResolvedValueOnce({
      insertedRecords: 0,
      existingRecords: 0,
      pendingState: receiptState,
      pendingMedia: descriptors,
    });
    const restorePendingState = jest.fn(async () => {});

    await expect(importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restorePendingState))
      .rejects.toThrow(expectedMessage);
    expect(restorePendingState).not.toHaveBeenCalled();
  }
});

test("missing, malformed, wrong-kind, and wrong-sized pending media are rejected before local restore", async () => {
  const pendingState = mediaTransferPendingState();
  const receiptState = { ...pendingState, operations: [pendingState.operations[0]!] };
  const cases: Array<{
    sessionId: string;
    pendingMedia: ReturnType<typeof mediaObject>[];
    encodedOverrides?: string[];
    wrongSize?: boolean;
    expectedMessage: string;
  }> = [
    { sessionId: "import-pending-media-missing", pendingMedia: [], expectedMessage: "has no transferred media" },
    {
      sessionId: "import-pending-media-malformed-base64",
      pendingMedia: [mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg=")],
      encodedOverrides: ["AQI!"],
      expectedMessage: "not canonical base64",
    },
    {
      sessionId: "import-pending-media-wrong-kind",
      pendingMedia: [mediaObject("transfer-receipt-0001", "receipt_recovery_photo_upload", "Bwg=")],
      expectedMessage: "has the wrong kind",
    },
    {
      sessionId: "import-pending-media-wrong-size",
      pendingMedia: [mediaObject("transfer-receipt-0001", "receipt_draft_create", "Bwg=")],
      wrongSize: true,
      expectedMessage: "has an invalid size",
    },
  ];

  for (const { sessionId, pendingMedia, expectedMessage } of cases) {
    const { attempt, pendingMedia: descriptors } = installPendingMediaArchive(
      retainedAttempt(sessionId),
      pendingMedia,
      cases.find((item) => item.sessionId === sessionId)?.encodedOverrides,
    );
    if (cases.find((item) => item.sessionId === sessionId)?.wrongSize) {
      descriptors[0] = { ...descriptors[0]!, sizeBytes: descriptors[0]!.sizeBytes + 1 };
    }
    fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
    finalizeImport.mockResolvedValueOnce({
      insertedRecords: 0,
      existingRecords: 0,
      pendingState: receiptState,
      pendingMedia: descriptors,
    });
    const restorePendingState = jest.fn(async () => {});

    await expect(importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restorePendingState))
      .rejects.toThrow(expectedMessage);
    expect(restorePendingState).not.toHaveBeenCalled();
    expect([...fileSystem.__files.keys()].some((uri) => uri.includes("receipt-sources/transfer-"))).toBe(false);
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

test.each([
  ["png", [137, 80, 78, 71, 13, 10, 26, 10]],
  ["jpg", [255, 216, 255, 224]],
] as const)("native intake preserves %s bytes based on signature", async (_, signature) => {
  const source = { uri: "file:///picked", originalName: "receipt.bin" };
  const bytes = Uint8Array.from([...signature, ...new Array(64).fill(0)]);
  fileSystem.__files.set(source.uri, bytes);
  await expect(normalizeReceiptImageSource(source, true)).resolves.toEqual(source);
  expect(fileSystem.__files.get(source.uri)).toEqual(bytes);
});

test("an incomplete private copy is discarded without deleting the user's receipt", () => {
  const uri = "file:///picked.jpg";
  const bytes = Uint8Array.from([255, 216, 255, 224, 1, 2, 3]);
  fileSystem.__files.set(uri, bytes);
  const copy = jest.spyOn(ExpoFileSystem.File.prototype, "copy").mockImplementationOnce(destination => {
    fileSystem.__files.set(destination.uri, bytes.slice(0, 4));
  });
  try {
    expect(() => retainReceiptSource({ uri, name: "picked.jpg" })).toThrow("could not be copied completely");
    expect([...fileSystem.__files.keys()]).toEqual([uri]);
    expect(fileSystem.__files.get(uri)).toEqual(bytes);
  } finally {
    copy.mockRestore();
  }
});

test("paired pending receipt exports and restores both files under one operation", async () => {
  const stagedInput = prepareStagedExport();
  const original = Buffer.from([1, 2, 3, 4]);
  const originalHash = createHash("sha256").update(original).digest("hex");
  const uri = `file:///documents/receipt-sources/receipt-pair.heic-${originalHash}.jpg`;
  const pendingState = mediaTransferPendingState();
  pendingState.operations.splice(1);
  const op = pendingState.operations[0]!;
  op.payloadJson = JSON.stringify({ ...JSON.parse(op.payloadJson), uri });
  op.payloadHash = pendingPayloadDigest(op.payloadJson);
  const jpeg = Buffer.from([7, 8, 9]);
  const imageHash = createHash("sha256").update(jpeg).digest("hex");
  fileSystem.__files.set(uri, jpeg);
  fileSystem.__files.set(uri + ".heic", original);
  jest.mocked(createSha256Digest)
    .mockReturnValueOnce({ update: jest.fn(), hex: () => digest })
    .mockReturnValueOnce({ update: jest.fn(), hex: () => imageHash })
    .mockReturnValueOnce({ update: jest.fn(), hex: () => originalHash });
  pickDirectory.mockResolvedValueOnce(new ExpoFileSystem.Directory("file:///exports"));
  finalizeExportInput.mockResolvedValueOnce({
    sessionId: "export-pair", direction: "export", sizeBytes: 1, sha256: digest,
    chunkSizeBytes: 1, chunkCount: 1, expiresAt: "2026-11-27T00:00:00.000Z",
  });
  fetchExportChunk.mockResolvedValueOnce({ index: 0, sizeBytes: 1, sha256: digest, bytesBase64: "DA==" });
  await exportHouseholdTransferArchive([op]);
  const objects = stagedInput().pendingMedia.objects;
  expect(objects).toHaveLength(2);
  expect(objects[1].operationId).toBe("original:" + op.operationId);
  expect(objects[1].bytesBase64).toBe(original.toString("base64"));
  const { attempt, pendingMedia } = installPendingMediaArchive(retainedAttempt("pair-import"), objects);
  fileSystem.__files.delete(uri);
  fileSystem.__files.delete(uri + ".heic");
  const restore = jest.fn(async (_state: HouseholdTransferPendingState) => {});
  for (const descriptors of [pendingMedia.slice(0, 1), pendingMedia]) {
    fetchImport.mockResolvedValueOnce(importStatus(attempt.sessionId, [], attempt.sizeBytes));
    finalizeImport.mockResolvedValueOnce({ insertedRecords: 0, existingRecords: 0, pendingState, pendingMedia: descriptors });
    const run = importHouseholdTransferArchive(attempt, jest.fn(async () => {}), restore);
    if (descriptors.length === 1) {
      await expect(run).rejects.toThrow("HEIC original");
      expect(restore).not.toHaveBeenCalled();
    } else await run;
  }
  const saved = JSON.parse(restore.mock.calls[0]![0].operations[0]!.payloadJson);
  expect(saved.uri).toContain(`.heic-${originalHash}.jpg`);
  expect(Array.from(fileSystem.__files.get(saved.uri)!)).toEqual([...jpeg]);
  expect(Array.from(fileSystem.__files.get(saved.uri + ".heic")!)).toEqual([...original]);
});

test.each(["Keep both", "JPEG only", "Cancel"])("HEIC retention respects the selection %s", async choice => {
  const source = { uri: "file:///picked.heic", originalName: "picked.heic" };
  const bytes = Buffer.alloc(80);
  bytes.writeUInt32BE(20);
  bytes.write("ftypheic", 4);
  fileSystem.__files.set(source.uri, bytes);
  fileSystem.__files.set("file:///converted.jpg", Uint8Array.from([255, 216, 255, 224]));
  const prompt = jest.spyOn(Alert, "alert").mockImplementationOnce((_title, _message, buttons) => {
    buttons!.find(b => b.text === choice)!.onPress!();
  });
  try {
    const selection = normalizeReceiptImageSource(source, true);
    if (choice === "Cancel") {
      await expect(selection).rejects.toThrow("cancelled");
      return;
    }
    const normalized = await selection;
    const saved = retainReceiptSource({ ...normalized, name: normalized.originalName });
    expect(fileSystem.__files.has(saved.uri + ".heic")).toBe(choice === "Keep both");
    if (choice === "Keep both") {
      expect(saved.uri).toContain(createHash("sha256").update(bytes).digest("hex"));
      expect(Array.from(fileSystem.__files.get(saved.uri + ".heic")!)).toEqual([...bytes]);
    }
    releaseReceiptSource(saved.uri);
    expect(fileSystem.__files.has(saved.uri)).toBe(false);
    expect(fileSystem.__files.has(saved.uri + ".heic")).toBe(false);
  } finally {
    expect(fileSystem.__files.get(source.uri)).toBe(bytes);
    prompt.mockRestore();
  }
});

test("a same-size change after HEIC conversion cannot replace the selected original", async () => {
  const source = { uri: "file:///picked.heic", originalName: "picked.heic" };
  const bytes = Buffer.alloc(80);
  bytes.writeUInt32BE(20);
  bytes.write("ftypheic", 4);
  fileSystem.__files.set(source.uri, bytes);
  fileSystem.__files.set("file:///converted.jpg", Uint8Array.from([255, 216, 255, 224]));
  const prompt = jest.spyOn(Alert, "alert").mockImplementationOnce((_title, _message, buttons) => {
    buttons!.find(b => b.text === "Keep both")!.onPress!();
  });
  try {
    const normalized = await normalizeReceiptImageSource(source, false);
    const changed = Buffer.from(bytes);
    changed[79] = 1;
    fileSystem.__files.set(source.uri, changed);
    expect(() => retainReceiptSource({ ...normalized, name: normalized.originalName })).toThrow(/original changed/);
    expect([...fileSystem.__files.keys()].sort()).toEqual(["file:///converted.jpg", source.uri]);
  } finally {
    prompt.mockRestore();
  }
});
