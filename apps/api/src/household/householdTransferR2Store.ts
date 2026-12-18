import { createHash, randomUUID } from "node:crypto";
import {
  createImportReader,
  createTransferMetadata,
  describeImport,
  descriptor,
  expectedChunkSize,
  HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES,
  HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES,
  HOUSEHOLD_TRANSFER_SESSION_TTL_MS,
  HouseholdTransferArchiveTooLargeError,
  HouseholdTransferSessionConflictError,
  HouseholdTransferSessionNotFoundError,
  HouseholdTransferSessionValidationError,
  parseMetadata,
  SESSION_ID_PATTERN,
  sha256,
  validateArchiveIdentity,
  validateSessionId,
  type HouseholdTransferDirection,
  type HouseholdTransferSessionMetadata,
  type HouseholdTransferStore,
  type HouseholdTransferStoreOptions,
} from "./householdTransferStoreShared.js";

/** A private R2 bucket reserved for temporary household transfer sessions. */
export interface R2HouseholdTransferBucket {
  put(key: string, value: Uint8Array, options: { onlyIf: Headers }): Promise<unknown>;
  get(key: string): Promise<{
    size: number;
    arrayBuffer(): Promise<ArrayBuffer>;
    body: ReadableStream<Uint8Array>;
  } | null>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
  delete(keys: string[]): Promise<void>;
}

const metadataKey = (sessionId: string) => `${sessionId}/session.json`;
const chunksPrefix = (sessionId: string) => `${sessionId}/chunks/`;
const chunkKey = (sessionId: string, index: number) => `${chunksPrefix(sessionId)}${index}.part`;

async function getObject(
  bucket: R2HouseholdTransferBucket,
  key: string,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<R2HouseholdTransferBucket["get"]>>> {
  if (!signal) return bucket.get(key);
  signal.throwIfAborted();

  // R2Bucket.get() has no AbortSignal option. Stop waiting for the lookup when
  // its consumer disconnects, and dispose the body if the lookup resolves late.
  const pending = bucket.get(key);
  let removeAbortListener: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("R2 object lookup was aborted"));
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });

  let object: Awaited<ReturnType<R2HouseholdTransferBucket["get"]>> | undefined;
  let received = false;
  try {
    object = await Promise.race([pending, aborted]);
    received = true;
    signal.throwIfAborted();
    return object;
  } catch (error) {
    if (signal.aborted) {
      if (received) {
        await object?.body.cancel(signal.reason).catch(() => undefined);
      } else {
        void pending.then(
          (lateObject) => lateObject?.body.cancel(signal.reason).catch(() => undefined),
          () => undefined,
        );
      }
      throw signal.reason ?? error;
    }
    throw error;
  } finally {
    removeAbortListener?.();
  }
}

// The precondition and write are one atomic R2 operation. A null result means
// the existing object won the race; never replace it with a later retry.
async function putNew(bucket: R2HouseholdTransferBucket, key: string, value: Buffer): Promise<boolean> {
  return await bucket.put(key, value, { onlyIf: new Headers({ "If-None-Match": "*" }) }) !== null;
}

export function createR2HouseholdTransferStore(
  bucket: R2HouseholdTransferBucket,
  options: HouseholdTransferStoreOptions = {},
): HouseholdTransferStore {
  const now = options.now ?? (() => new Date());
  const ttlMs = options.ttlMs ?? HOUSEHOLD_TRANSFER_SESSION_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error("Household transfer session TTL must be a positive safe integer");
  }

  async function loadSession(householdId: string, sessionId: string, direction: HouseholdTransferDirection) {
    validateSessionId(sessionId);
    const object = await bucket.get(metadataKey(sessionId));
    if (!object) throw new HouseholdTransferSessionNotFoundError("Transfer session was not found");
    if (object.size > 16 * 1024) throw new HouseholdTransferSessionValidationError("Transfer session metadata is invalid");
    const metadata = parseMetadata(Buffer.from(await object.arrayBuffer()).toString("utf8"));
    if (metadata.sessionId !== sessionId || metadata.householdId !== householdId || metadata.direction !== direction
      || Date.parse(metadata.expiresAt) <= now().getTime()) {
      throw new HouseholdTransferSessionNotFoundError("Transfer session was not found");
    }
    return metadata;
  }

  async function publish(metadata: HouseholdTransferSessionMetadata): Promise<void> {
    if (!await putNew(bucket, metadataKey(metadata.sessionId), Buffer.from(JSON.stringify(metadata)))) {
      throw new HouseholdTransferSessionConflictError("Transfer session already exists");
    }
  }

  async function readChunk(
    metadata: HouseholdTransferSessionMetadata,
    index: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    signal?.throwIfAborted();
    const size = expectedChunkSize(metadata, index);
    const object = await getObject(bucket, chunkKey(metadata.sessionId, index), signal);
    if (!object || object.size !== size) {
      await object?.body.cancel().catch(() => undefined);
      throw new HouseholdTransferSessionValidationError(`Transfer chunk ${index} has an invalid staged size`);
    }

    // R2ObjectBody.arrayBuffer() cannot be interrupted. Consume its body stream
    // directly so a disconnected response can cancel the object transfer.
    const reader = object.body.getReader();
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    let completed = false;
    let abort: (() => void) | undefined;
    try {
      if (signal) {
        abort = () => { void reader.cancel(signal.reason).catch(() => undefined); };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      }
      while (true) {
        signal?.throwIfAborted();
        const next = await reader.read();
        if (next.done) {
          completed = true;
          break;
        }
        bytesRead += next.value.byteLength;
        if (bytesRead > size) {
          throw new HouseholdTransferSessionValidationError(`Transfer chunk ${index} has an invalid staged size`);
        }
        chunks.push(Buffer.from(next.value));
      }
    } finally {
      if (signal && abort) signal.removeEventListener("abort", abort);
      if (!completed) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    signal?.throwIfAborted();
    if (bytesRead !== size) {
      throw new HouseholdTransferSessionValidationError(`Transfer chunk ${index} has an invalid staged size`);
    }
    return Buffer.concat(chunks, bytesRead);
  }

  async function importStatusFor(metadata: HouseholdTransferSessionMetadata) {
    const prefix = chunksPrefix(metadata.sessionId);
    const received = new Set<number>();
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
      for (const { key } of page.objects) {
        if (!key.startsWith(prefix)) continue;
        const match = /^(0|[1-9]\d*)\.part$/.exec(key.slice(prefix.length));
        if (!match) continue;
        const index = Number(match[1]);
        if (Number.isSafeInteger(index) && index < metadata.chunkCount) received.add(index);
      }
      if (!page.truncated) break;
      if (!page.cursor || page.cursor === cursor) throw new Error("Transfer chunk listing has no continuation cursor");
      cursor = page.cursor;
    } while (true);
    return describeImport(metadata, [...received].sort((a, b) => a - b));
  }

  async function openImport(householdId: string, sessionId: string) {
    const metadata = await loadSession(householdId, sessionId, "import");
    const status = await importStatusFor(metadata);
    return createImportReader(metadata, status, (index, signal) => readChunk(metadata, index, signal));
  }

  const store: HouseholdTransferStore = {
    async createExport(householdId, archive, signal) {
      signal?.throwIfAborted();
      const sessionId = randomUUID();
      const hash = createHash("sha256");
      const stagedKeys: string[] = [];
      let sizeBytes = 0;
      let chunk = Buffer.allocUnsafe(HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES);
      let used = 0;
      let publicationAttempted = false;
      let uncertainChunkKey: string | undefined;
      async function flush() {
        signal?.throwIfAborted();
        const key = chunkKey(sessionId, stagedKeys.length);
        // A failed PUT response can be ambiguous. Track its key before issuing
        // the request and do not clean it up until the PUT has settled.
        uncertainChunkKey = key;
        const stored = await putNew(bucket, key, chunk.subarray(0, used));
        if (!stored) {
          // A definite conditional-write conflict belongs to another
          // operation. Never include that key in cleanup.
          uncertainChunkKey = undefined;
          signal?.throwIfAborted();
          throw new HouseholdTransferSessionConflictError("Transfer export chunk already exists");
        }
        stagedKeys.push(key);
        uncertainChunkKey = undefined;
        signal?.throwIfAborted();
        chunk = Buffer.allocUnsafe(HOUSEHOLD_TRANSFER_CHUNK_SIZE_BYTES);
        used = 0;
      }
      try {
        for await (const part of Buffer.isBuffer(archive) ? [archive] : archive) {
          signal?.throwIfAborted();
          sizeBytes += part.length;
          if (sizeBytes > HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES) {
            throw new HouseholdTransferArchiveTooLargeError(
              `Transfer archive exceeds the ${HOUSEHOLD_TRANSFER_MAX_ARCHIVE_BYTES} byte staging limit`,
            );
          }
          hash.update(part);
          for (let offset = 0; offset < part.length;) {
            signal?.throwIfAborted();
            const length = Math.min(part.length - offset, chunk.length - used);
            part.copy(chunk, used, offset, offset + length);
            used += length;
            offset += length;
            if (used === chunk.length) await flush();
          }
        }
        if (used > 0) await flush();
        signal?.throwIfAborted();
        const metadata = createTransferMetadata(sessionId, "export", householdId, sizeBytes, hash.digest("hex"), now(), ttlMs);
        // If publication has an ambiguous result, preserve the chunks. A bucket
        // lifecycle rule reclaims them without risking a published broken session.
        signal?.throwIfAborted();
        publicationAttempted = true;
        await publish(metadata);
        return descriptor(metadata);
      } catch (error) {
        const cleanupKeys = [
          ...stagedKeys,
          ...(uncertainChunkKey ? [uncertainChunkKey] : []),
        ];
        if (!publicationAttempted && cleanupKeys.length > 0) {
          try {
            await bucket.delete(cleanupKeys);
          } catch (cleanupError) {
            throw new AggregateError(
              [error, cleanupError],
              "Household transfer export failed and staged chunk cleanup also failed",
            );
          }
        }
        throw error;
      }
    },
    async finalizeExportInput(inputScope, sessionId, householdId, buildArchive) {
      await loadSession(inputScope, sessionId, "import");
      const resultKey = `${sessionId}/finalized-export`;
      async function existingResult() {
        const object = await bucket.get(resultKey);
        if (!object) return null;
        if (object.size !== 36) throw new HouseholdTransferSessionValidationError("Transfer export result is invalid");
        const exportId = Buffer.from(await object.arrayBuffer()).toString("utf8");
        if (!SESSION_ID_PATTERN.test(exportId)) throw new HouseholdTransferSessionValidationError("Transfer export result is invalid");
        return store.exportStatus(householdId, exportId);
      }
      const existing = await existingResult();
      if (existing) return existing;
      const exported = await store.createExport(householdId, await buildArchive(await openImport(inputScope, sessionId)));
      await loadSession(inputScope, sessionId, "import");
      if (await putNew(bucket, resultKey, Buffer.from(exported.sessionId))) return exported;
      const winner = await existingResult();
      if (!winner) throw new HouseholdTransferSessionConflictError("Transfer export result was not found");
      return winner;
    },
    async createImport(householdId, input) {
      validateArchiveIdentity(input.sizeBytes, input.sha256);
      const metadata = createTransferMetadata(randomUUID(), "import", householdId, input.sizeBytes, input.sha256, now(), ttlMs);
      await publish(metadata);
      return describeImport(metadata, []);
    },
    async exportStatus(householdId, sessionId) {
      return descriptor(await loadSession(householdId, sessionId, "export"));
    },
    async importStatus(householdId, sessionId) {
      return importStatusFor(await loadSession(householdId, sessionId, "import"));
    },
    async readExportChunk(householdId, sessionId, index) {
      const metadata = await loadSession(householdId, sessionId, "export");
      const buffer = await readChunk(metadata, index);
      return { descriptor: { index, sizeBytes: buffer.length, sha256: sha256(buffer) }, buffer };
    },
    async writeImportChunk(householdId, sessionId, index, buffer) {
      const metadata = await loadSession(householdId, sessionId, "import");
      const size = expectedChunkSize(metadata, index);
      if (buffer.length !== size) {
        throw new HouseholdTransferSessionValidationError(`Transfer chunk ${index} must contain exactly ${size} bytes`);
      }
      if (!await putNew(bucket, chunkKey(sessionId, index), buffer)) {
        const existing = await readChunk(metadata, index);
        if (!existing.equals(buffer)) {
          throw new HouseholdTransferSessionConflictError(`Transfer chunk ${index} was already uploaded with different bytes`);
        }
      }
      return { index, sizeBytes: buffer.length, sha256: sha256(buffer) };
    },
    openImport,
  };
  return store;
}
