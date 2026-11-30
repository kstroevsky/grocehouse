import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Database } from "../../db/client.js";
import type { AccessContext } from "../../household/accessContext.js";
import {
  HouseholdBackupImportConflictError,
  HouseholdBackupSchemaError,
  importHouseholdTransferBackup,
} from "../../household/householdBackupImport.js";
import {
  decodeHouseholdTransferPendingMediaObjects,
  decodeHouseholdTransferBackup,
  exportHouseholdTransferBackup,
  householdTransferBackupSummary,
  householdTransferPendingMedia,
  householdTransferPendingState,
} from "../../household/householdTransferBackup.js";
import { createHouseholdTransferPendingState } from "../../household/householdTransferPendingState.js";
import {
  HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES,
  HouseholdTransferArchiveTooLargeError,
  HouseholdTransferSessionConflictError,
  HouseholdTransferSessionNotFoundError,
  HouseholdTransferSessionValidationError,
  type HouseholdTransferStore,
} from "../../household/householdTransferStore.js";
import type { ReceiptMediaStore } from "../../receipts/receiptMediaStore.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };

interface HouseholdTransferRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  apiError: ApiError;
  receiptMediaStore: ReceiptMediaStore;
  transferStore: HouseholdTransferStore;
}

function objectBody(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new HouseholdTransferSessionValidationError("Transfer request body must be an object");
  }
  return input as Record<string, unknown>;
}

function importSessionRequest(input: unknown): { sizeBytes: number; sha256: string } {
  const body = objectBody(input);
  if (typeof body.sizeBytes !== "number" || !Number.isSafeInteger(body.sizeBytes) || body.sizeBytes <= 0) {
    throw new HouseholdTransferSessionValidationError("Transfer archive size must be a positive safe integer");
  }
  if (typeof body.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.sha256)) {
    throw new HouseholdTransferSessionValidationError("Transfer archive SHA-256 must be a lowercase digest");
  }
  return { sizeBytes: body.sizeBytes, sha256: body.sha256 };
}

function exportPendingOperations(input: unknown): unknown {
  if (input === undefined || input === null) return undefined;
  return objectBody(input).pendingOperations;
}

function exportPendingMedia(input: unknown): unknown {
  if (input === undefined || input === null) return undefined;
  return objectBody(input).pendingMedia;
}

function chunkBytes(input: unknown): Buffer {
  const body = objectBody(input);
  if (typeof body.bytesBase64 !== "string" || !body.bytesBase64) {
    throw new HouseholdTransferSessionValidationError("Transfer chunk bytesBase64 must be a non-empty string");
  }
  const buffer = Buffer.from(body.bytesBase64, "base64");
  if (buffer.toString("base64") !== body.bytesBase64) {
    throw new HouseholdTransferSessionValidationError("Transfer chunk bytesBase64 must be canonical base64");
  }
  return buffer;
}

function chunkIndex(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new HouseholdTransferSessionValidationError("Transfer chunk index is invalid");
  const index = Number(raw);
  if (!Number.isSafeInteger(index)) throw new HouseholdTransferSessionValidationError("Transfer chunk index is invalid");
  return index;
}

function transferError(apiError: ApiError, error: unknown): never {
  if (error instanceof HouseholdTransferSessionNotFoundError) throw apiError(404, error.message);
  if (error instanceof HouseholdTransferArchiveTooLargeError) throw apiError(413, error.message);
  if (error instanceof HouseholdTransferSessionConflictError) throw apiError(409, error.message);
  if (error instanceof HouseholdTransferSessionValidationError) throw apiError(400, error.message);
  if (error instanceof HouseholdBackupImportConflictError) throw apiError(409, error.message);
  if (error instanceof HouseholdBackupSchemaError) throw apiError(400, error.message);
  throw error;
}

export function registerHouseholdTransferRoutes(
  app: FastifyInstance,
  { db, accessFor, apiError, receiptMediaStore, transferStore }: HouseholdTransferRouteDependencies,
): void {
  app.post(
    "/household/transfer/exports",
    { bodyLimit: HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES },
    async (request) => {
      const access = accessFor(request);
      try {
        let pendingState;
        let pendingMedia;
        try {
          pendingState = createHouseholdTransferPendingState(access.memberId, exportPendingOperations(request.body));
          pendingMedia = decodeHouseholdTransferPendingMediaObjects(exportPendingMedia(request.body) ?? [], pendingState);
        } catch (error) {
          throw new HouseholdTransferSessionValidationError(
            error instanceof Error ? error.message : "Pending state is invalid",
          );
        }
        const backup = await exportHouseholdTransferBackup(
          db,
          receiptMediaStore,
          access.householdId,
          pendingState,
          undefined,
          pendingMedia,
        );
        const archive = Buffer.from(JSON.stringify(backup), "utf8");
        return { transfer: await transferStore.createExport(access.householdId, archive) };
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>("/household/transfer/exports/:sessionId", async (request) => {
    const access = accessFor(request);
    try {
      return { transfer: await transferStore.exportStatus(access.householdId, request.params.sessionId) };
    } catch (error) {
      transferError(apiError, error);
    }
  });

  app.get<{ Params: { sessionId: string; index: string } }>(
    "/household/transfer/exports/:sessionId/chunks/:index",
    async (request) => {
      const access = accessFor(request);
      try {
        const chunk = await transferStore.readExportChunk(
          access.householdId,
          request.params.sessionId,
          chunkIndex(request.params.index),
        );
        return { chunk: { ...chunk.descriptor, bytesBase64: chunk.buffer.toString("base64") } };
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );

  app.post(
    "/household/transfer/imports",
    { bodyLimit: 16 * 1024 },
    async (request) => {
      const access = accessFor(request);
      try {
        return { transfer: await transferStore.createImport(access.householdId, importSessionRequest(request.body)) };
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>("/household/transfer/imports/:sessionId", async (request) => {
    const access = accessFor(request);
    try {
      return { transfer: await transferStore.importStatus(access.householdId, request.params.sessionId) };
    } catch (error) {
      transferError(apiError, error);
    }
  });

  app.put<{ Params: { sessionId: string; index: string } }>(
    "/household/transfer/imports/:sessionId/chunks/:index",
    { bodyLimit: 1024 * 1024 },
    async (request) => {
      const access = accessFor(request);
      try {
        const descriptor = await transferStore.writeImportChunk(
          access.householdId,
          request.params.sessionId,
          chunkIndex(request.params.index),
          chunkBytes(request.body),
        );
        return { chunk: descriptor };
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/household/transfer/imports/:sessionId/finalize",
    async (request) => {
      const access = accessFor(request);
      try {
        const archive = await transferStore.readCompleteImport(access.householdId, request.params.sessionId);
        let backup;
        try {
          backup = decodeHouseholdTransferBackup(JSON.parse(archive.toString("utf8")), access.householdId);
        } catch (error) {
          if (error instanceof Error) throw apiError(400, error.message);
          throw error;
        }
        let pendingState;
        let pendingMedia;
        try {
          pendingState = householdTransferPendingState(backup, access.memberId);
          pendingMedia = householdTransferPendingMedia(backup, access.memberId);
        } catch (error) {
          if (error instanceof Error) throw apiError(400, error.message);
          throw error;
        }
        const result = await importHouseholdTransferBackup(db, receiptMediaStore, backup);
        return {
          result: { ...result, pendingState, pendingMedia },
          summary: householdTransferBackupSummary(backup),
        };
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );
}
