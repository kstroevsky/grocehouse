import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Database, DatabaseSession } from "../../db/client.js";
import type { AccessContext } from "../../household/accessContext.js";
import {
  HouseholdBackupImportConflictError,
  HouseholdBackupSchemaError,
  importHouseholdTransferBackup,
} from "../../household/householdBackupImport.js";
import {
  decodeHouseholdTransferPendingMediaObjects,
  decodeHouseholdTransferBackup,
  streamHouseholdTransferBackup,
  householdTransferBackupSummary,
  householdTransferPendingMedia,
  householdTransferPendingMediaDescriptors,
  householdTransferPendingState,
} from "../../household/householdTransferBackup.js";
import { createHouseholdTransferPendingState } from "../../household/householdTransferPendingState.js";
import {
  StagedRetainedMediaPayload,
  readHouseholdTransferJson,
  streamStagedRetainedMedia,
} from "../../household/householdTransferImportJson.js";
import {
  HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES,
  HouseholdTransferArchiveTooLargeError,
  HouseholdTransferSessionConflictError,
  HouseholdTransferSessionNotFoundError,
  HouseholdTransferSessionValidationError,
  type HouseholdTransferStore,
} from "../../household/householdTransferStoreShared.js";
import type { ReceiptMediaStore } from "../../receipts/receiptMediaStore.js";

type ApiError = (statusCode: number, message: string) => Error & { statusCode: number };

interface HouseholdTransferRouteDependencies {
  db: Database;
  accessFor(request: FastifyRequest): AccessContext;
  recheckAccess(request: FastifyRequest, tx?: DatabaseSession): Promise<void>;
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

// Reuse the chunk store while isolating pending export inputs from household
// imports and from other members of the same household.
function exportInputScope(access: AccessContext): string {
  return `export-input:${JSON.stringify([access.householdId, access.memberId])}`;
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

interface PendingMediaArchiveRange {
  start: number;
  end: number;
  sizeBytes: number;
  sha256: string;
}

function pendingMediaRange(input: unknown): PendingMediaArchiveRange {
  const query = objectBody(input);
  const readInteger = (field: string, minimum: number): number => {
    const raw = query[field];
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
      throw new HouseholdTransferSessionValidationError(`Pending media ${field} is invalid`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new HouseholdTransferSessionValidationError(`Pending media ${field} is invalid`);
    }
    return value;
  };
  const start = readInteger("start", 0);
  const end = readInteger("end", 1);
  const sizeBytes = readInteger("sizeBytes", 1);
  if (end <= start) throw new HouseholdTransferSessionValidationError("Pending media archive range is invalid");
  if (typeof query.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(query.sha256)) {
    throw new HouseholdTransferSessionValidationError("Pending media SHA-256 is invalid");
  }
  return { start, end, sizeBytes, sha256: query.sha256 };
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
  { db, accessFor, recheckAccess, apiError, receiptMediaStore, transferStore }: HouseholdTransferRouteDependencies,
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
        const archive = streamHouseholdTransferBackup(
          db,
          receiptMediaStore,
          access.householdId,
          pendingState,
          undefined,
          pendingMedia,
          undefined,
          request.signal,
        );
        const transfer = await transferStore.createExport(access.householdId, archive, request.signal);
        await recheckAccess(request);
        return { transfer };
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );

  app.get<{ Params: { sessionId: string } }>("/household/transfer/exports/:sessionId", async (request) => {
    const access = accessFor(request);
    try {
      const transfer = await transferStore.exportStatus(access.householdId, request.params.sessionId);
      await recheckAccess(request);
      return { transfer };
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
        await recheckAccess(request);
        return { chunk: { ...chunk.descriptor, bytesBase64: chunk.buffer.toString("base64") } };
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );

  app.post("/household/transfer/export-inputs", { bodyLimit: 16 * 1024 }, async (request) => {
    const access = accessFor(request);
    try {
      return { transfer: await transferStore.createImport(exportInputScope(access), importSessionRequest(request.body)) };
    } catch (error) {
      transferError(apiError, error);
    }
  });

  app.get<{ Params: { sessionId: string } }>("/household/transfer/export-inputs/:sessionId", async (request) => {
    const access = accessFor(request);
    try {
      return { transfer: await transferStore.importStatus(exportInputScope(access), request.params.sessionId) };
    } catch (error) {
      transferError(apiError, error);
    }
  });

  app.put<{ Params: { sessionId: string; index: string } }>(
    "/household/transfer/export-inputs/:sessionId/chunks/:index",
    { bodyLimit: 1024 * 1024 },
    async (request) => {
      const access = accessFor(request);
      try {
        return { chunk: await transferStore.writeImportChunk(
          exportInputScope(access), request.params.sessionId, chunkIndex(request.params.index), chunkBytes(request.body),
        ) };
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/household/transfer/export-inputs/:sessionId/finalize",
    async (request) => {
      const access = accessFor(request);
      try {
        const transfer = await transferStore.finalizeExportInput(
          exportInputScope(access), request.params.sessionId, access.householdId,
          async (archive) => {
            let pendingState;
            let pendingMedia;
            try {
              const input = objectBody(await readHouseholdTransferJson(archive));
              pendingState = createHouseholdTransferPendingState(access.memberId, input.pendingOperations);
              pendingMedia = decodeHouseholdTransferPendingMediaObjects(objectBody(input.pendingMedia).objects, pendingState);
            } catch (error) {
              if (error instanceof HouseholdTransferArchiveTooLargeError) throw error;
              if (error instanceof Error) throw new HouseholdTransferSessionValidationError(error.message);
              throw error;
            }
            return streamHouseholdTransferBackup(
              db, receiptMediaStore, access.householdId, pendingState, undefined, pendingMedia, archive,
            );
          },
        );
        await recheckAccess(request);
        return { transfer };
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
        const archive = await transferStore.openImport(access.householdId, request.params.sessionId);
        let backup;
        try {
          backup = decodeHouseholdTransferBackup(await readHouseholdTransferJson(archive), access.householdId);
        } catch (error) {
          if (error instanceof HouseholdTransferArchiveTooLargeError) throw error;
          if (error instanceof Error) throw apiError(400, error.message);
          throw error;
        }
        let pendingState;
        let pendingMedia;
        try {
          pendingState = householdTransferPendingState(backup, access.memberId);
          pendingMedia = householdTransferPendingMediaDescriptors(backup, access.memberId);
        } catch (error) {
          if (error instanceof Error) throw apiError(400, error.message);
          throw error;
        }
        const result = await importHouseholdTransferBackup(db, receiptMediaStore, backup, {
          archive, recheckAccess: tx => recheckAccess(request, tx),
        });
        return {
          result: { ...result, pendingState, pendingMedia },
          summary: householdTransferBackupSummary(backup),
        };
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );

  app.get<{
    Params: { sessionId: string; operationId: string };
    Querystring: { start: string; end: string; sizeBytes: string; sha256: string };
  }>(
    "/household/transfer/imports/:sessionId/pending-media/:operationId",
    async (request, reply) => {
      const access = accessFor(request);
      try {
        const archive = await transferStore.openImport(access.householdId, request.params.sessionId);
        const payload = pendingMediaRange(request.query);
        if (payload.end > archive.sizeBytes) {
          throw new HouseholdTransferSessionValidationError("Pending media archive range exceeds the transfer size");
        }
        let backup;
        try {
          backup = decodeHouseholdTransferBackup(await readHouseholdTransferJson(archive), access.householdId);
        } catch (error) {
          if (error instanceof HouseholdTransferArchiveTooLargeError) throw error;
          if (error instanceof Error) throw apiError(400, error.message);
          throw error;
        }
        let descriptors;
        let objects;
        try {
          descriptors = householdTransferPendingMediaDescriptors(backup, access.memberId);
          objects = householdTransferPendingMedia(backup, access.memberId);
        } catch (error) {
          if (error instanceof Error) throw apiError(400, error.message);
          throw error;
        }
        const descriptor = descriptors.find((candidate) => candidate.operationId === request.params.operationId);
        if (!descriptor) throw apiError(404, "Pending media not found");
        if (
          descriptor.archiveRange.start !== payload.start
          || descriptor.archiveRange.end !== payload.end
          || descriptor.sizeBytes !== payload.sizeBytes
          || descriptor.sha256 !== payload.sha256
        ) {
          throw new HouseholdTransferSessionValidationError("Pending media descriptor does not match the staged archive");
        }
        const object = objects.find((candidate) => candidate.operationId === request.params.operationId);
        if (!object || !(object.bytesBase64 instanceof StagedRetainedMediaPayload)) {
          throw apiError(404, "Pending media not found");
        }
        await recheckAccess(request);
        const responseAbort = new AbortController();
        let responseFinished = false;
        reply.raw.once("finish", () => {
          responseFinished = true;
        });
        reply.raw.once("close", () => {
          if (!responseFinished) {
            responseAbort.abort(new Error("Pending media response was closed before completion"));
          }
        });
        return reply
          .type("application/octet-stream")
          .header("content-length", String(payload.sizeBytes))
          .header("cache-control", "no-store")
          .send(Readable.from(streamStagedRetainedMedia(archive, object.bytesBase64, responseAbort.signal)));
      } catch (error) {
        transferError(apiError, error);
      }
    },
  );
}
