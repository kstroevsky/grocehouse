import { requestJson } from "./request";

export interface HouseholdTransferSession {
  sessionId: string;
  direction: "export" | "import";
  sizeBytes: number;
  sha256: string;
  chunkSizeBytes: number;
  chunkCount: number;
  expiresAt: string;
}

export interface HouseholdTransferImportStatus extends HouseholdTransferSession {
  receivedChunkIndexes: number[];
  missingChunkIndexes: number[];
  complete: boolean;
}

export interface HouseholdTransferChunk {
  index: number;
  sizeBytes: number;
  sha256: string;
}

export interface HouseholdTransferExportChunk extends HouseholdTransferChunk {
  bytesBase64: string;
}

export interface HouseholdTransferPendingOperation {
  operationId: string;
  kind: string;
  payloadJson: string;
  payloadHash: string;
  eventAt: string;
  state: "pending" | "failed";
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

export interface HouseholdTransferPendingState {
  content: "mobile_outbox_v1";
  memberId: string;
  operations: HouseholdTransferPendingOperation[];
}

export type HouseholdTransferPendingMediaKind = "receipt_native_create" | "receipt_draft_create" | "receipt_manual_intake_recover" | "receipt_recovery_photo_upload";

export interface HouseholdTransferPendingMediaObject {
  operationId: string;
  kind: HouseholdTransferPendingMediaKind;
  sha256: string;
  sizeBytes: number;
  bytesBase64: string;
}

export interface HouseholdTransferPendingMediaDescriptor {
  operationId: string;
  kind: HouseholdTransferPendingMediaKind;
  sha256: string;
  sizeBytes: number;
  // Half-open UTF-8 byte range of the base64 characters, excluding JSON quotes.
  archiveRange: { start: number; end: number };
}

export interface HouseholdTransferImportResult {
  insertedRecords: number;
  existingRecords: number;
  legacyStocktakeEvidenceMissing?: true;
  pendingState?: HouseholdTransferPendingState | null;
  pendingMedia?: HouseholdTransferPendingMediaDescriptor[];
}

export async function createHouseholdTransferExport(input?: {
  pendingOperations: HouseholdTransferPendingOperation[];
  pendingMedia?: HouseholdTransferPendingMediaObject[];
}): Promise<HouseholdTransferSession> {
  return (await requestJson<{ transfer: HouseholdTransferSession }>("/household/transfer/exports", {
    method: "POST",
    ...(input ? { body: JSON.stringify(input) } : {}),
  })).transfer;
}

export async function fetchHouseholdTransferExportChunk(
  sessionId: string,
  index: number,
): Promise<HouseholdTransferExportChunk> {
  return (await requestJson<{ chunk: HouseholdTransferExportChunk }>(
    `/household/transfer/exports/${encodeURIComponent(sessionId)}/chunks/${index}`,
  )).chunk;
}

export async function createHouseholdTransferExportInput(input: {
  sizeBytes: number;
  sha256: string;
}): Promise<HouseholdTransferImportStatus> {
  return (await requestJson<{ transfer: HouseholdTransferImportStatus }>("/household/transfer/export-inputs", {
    method: "POST",
    body: JSON.stringify(input),
  })).transfer;
}

export async function fetchHouseholdTransferExportInput(sessionId: string): Promise<HouseholdTransferImportStatus> {
  return (await requestJson<{ transfer: HouseholdTransferImportStatus }>(
    `/household/transfer/export-inputs/${encodeURIComponent(sessionId)}`,
  )).transfer;
}

export async function uploadHouseholdTransferExportInputChunk(
  sessionId: string,
  index: number,
  bytesBase64: string,
): Promise<HouseholdTransferChunk> {
  return (await requestJson<{ chunk: HouseholdTransferChunk }>(
    `/household/transfer/export-inputs/${encodeURIComponent(sessionId)}/chunks/${index}`,
    { method: "PUT", body: JSON.stringify({ bytesBase64 }) },
  )).chunk;
}

export async function finalizeHouseholdTransferExportInput(sessionId: string): Promise<HouseholdTransferSession> {
  return (await requestJson<{ transfer: HouseholdTransferSession }>(
    `/household/transfer/export-inputs/${encodeURIComponent(sessionId)}/finalize`,
    { method: "POST" },
  )).transfer;
}

export async function createHouseholdTransferImport(input: {
  sizeBytes: number;
  sha256: string;
}): Promise<HouseholdTransferImportStatus> {
  return (await requestJson<{ transfer: HouseholdTransferImportStatus }>("/household/transfer/imports", {
    method: "POST",
    body: JSON.stringify(input),
  })).transfer;
}

export async function fetchHouseholdTransferImport(
  sessionId: string,
): Promise<HouseholdTransferImportStatus> {
  return (await requestJson<{ transfer: HouseholdTransferImportStatus }>(
    `/household/transfer/imports/${encodeURIComponent(sessionId)}`,
  )).transfer;
}

export async function uploadHouseholdTransferImportChunk(
  sessionId: string,
  index: number,
  bytesBase64: string,
): Promise<HouseholdTransferChunk> {
  return (await requestJson<{ chunk: HouseholdTransferChunk }>(
    `/household/transfer/imports/${encodeURIComponent(sessionId)}/chunks/${index}`,
    { method: "PUT", body: JSON.stringify({ bytesBase64 }) },
  )).chunk;
}

export async function finalizeHouseholdTransferImport(
  sessionId: string,
): Promise<HouseholdTransferImportResult> {
  return (await requestJson<{ result: HouseholdTransferImportResult }>(
    `/household/transfer/imports/${encodeURIComponent(sessionId)}/finalize`,
    { method: "POST" },
  )).result;
}
