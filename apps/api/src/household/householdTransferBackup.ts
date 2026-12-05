import { createHash } from "node:crypto";
import type { Database, DatabaseSession } from "../db/client.js";
import type { ReceiptMediaStore } from "../receipts/receiptMediaStore.js";
import { receiptMediaStorageKey } from "../receipts/receiptMediaIntegrity.js";
import {
  decodeHouseholdBackup,
  exportHouseholdBackupSnapshot,
  HOUSEHOLD_BACKUP_KIND,
  HOUSEHOLD_BACKUP_TABLES,
  type HouseholdBackupRow,
  type HouseholdBackupTable,
  type HouseholdBackupV1,
} from "./householdBackup.js";
import {
  decodeHouseholdTransferPendingState,
  type HouseholdTransferPendingState,
} from "./householdTransferPendingState.js";

const HOUSEHOLD_TRANSFER_V2_FORMAT_VERSION = 2;
const HOUSEHOLD_TRANSFER_V3_FORMAT_VERSION = 3;
const HOUSEHOLD_TRANSFER_V4_FORMAT_VERSION = 4;
export const HOUSEHOLD_TRANSFER_FORMAT_VERSION = 5;
export const HOUSEHOLD_TRANSFER_MEDIA_CONTENT = "embedded_base64";
export const HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE = "stocktake_observations";
export const HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS = [
  "id",
  "household_id",
  "session_id",
  "client_observation_id",
  "view_type",
  "media_storage_key",
  "original_name",
  "content_type",
  "size_bytes",
  "sha256",
  "captured_at",
  "created_by_member_id",
  "created_at",
] as const;
export type HouseholdTransferTable =
  | HouseholdBackupTable
  | typeof HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE;
export const HOUSEHOLD_TRANSFER_TABLES = Object.freeze([
  ...HOUSEHOLD_BACKUP_TABLES,
  HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE,
] as const);

export interface HouseholdTransferMediaObject {
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  bytesBase64: string;
}

export type HouseholdTransferPendingMediaKind = "receipt_draft_create" | "receipt_manual_intake_recover" | "receipt_recovery_photo_upload";

export interface HouseholdTransferPendingMediaObject {
  operationId: string;
  kind: HouseholdTransferPendingMediaKind;
  sha256: string;
  sizeBytes: number;
  bytesBase64: string;
}

export interface HouseholdBackupV2 {
  kind: typeof HOUSEHOLD_BACKUP_KIND;
  formatVersion: typeof HOUSEHOLD_TRANSFER_V2_FORMAT_VERSION;
  exportedAt: string;
  householdId: string;
  media: {
    content: typeof HOUSEHOLD_TRANSFER_MEDIA_CONTENT;
    objects: HouseholdTransferMediaObject[];
  };
  recordCounts: Record<HouseholdBackupTable, number>;
  tables: Record<HouseholdBackupTable, HouseholdBackupRow[]>;
}

export interface HouseholdBackupV3 {
  kind: typeof HOUSEHOLD_BACKUP_KIND;
  formatVersion: typeof HOUSEHOLD_TRANSFER_V3_FORMAT_VERSION;
  exportedAt: string;
  householdId: string;
  media: {
    content: typeof HOUSEHOLD_TRANSFER_MEDIA_CONTENT;
    objects: HouseholdTransferMediaObject[];
  };
  recordCounts: Record<HouseholdTransferTable, number>;
  tables: Record<HouseholdTransferTable, HouseholdBackupRow[]>;
}

export interface HouseholdBackupV4 {
  kind: typeof HOUSEHOLD_BACKUP_KIND;
  formatVersion: typeof HOUSEHOLD_TRANSFER_V4_FORMAT_VERSION;
  exportedAt: string;
  householdId: string;
  media: {
    content: typeof HOUSEHOLD_TRANSFER_MEDIA_CONTENT;
    objects: HouseholdTransferMediaObject[];
  };
  pendingState: HouseholdTransferPendingState;
  recordCounts: Record<HouseholdTransferTable, number>;
  tables: Record<HouseholdTransferTable, HouseholdBackupRow[]>;
}

export interface HouseholdBackupV5 {
  kind: typeof HOUSEHOLD_BACKUP_KIND;
  formatVersion: typeof HOUSEHOLD_TRANSFER_FORMAT_VERSION;
  exportedAt: string;
  householdId: string;
  media: {
    content: typeof HOUSEHOLD_TRANSFER_MEDIA_CONTENT;
    objects: HouseholdTransferMediaObject[];
  };
  pendingState: HouseholdTransferPendingState;
  pendingMedia: {
    content: typeof HOUSEHOLD_TRANSFER_MEDIA_CONTENT;
    objects: HouseholdTransferPendingMediaObject[];
  };
  recordCounts: Record<HouseholdTransferTable, number>;
  tables: Record<HouseholdTransferTable, HouseholdBackupRow[]>;
}

export type HouseholdTransferBackup = HouseholdBackupV2 | HouseholdBackupV3 | HouseholdBackupV4 | HouseholdBackupV5;

export interface HouseholdTransferMediaBytes {
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  buffer: Buffer;
}

interface MediaReference {
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  label: string;
}

function transferError(message: string): Error {
  return new Error(`Invalid household transfer backup: ${message}`);
}

function requiredString(row: HouseholdBackupRow, field: string, label: string): string {
  const value = row[field];
  if (typeof value !== "string" || !value) throw transferError(`${label}.${field} must be a non-empty string`);
  return value;
}

function requiredSize(row: HouseholdBackupRow, field: string, label: string): number {
  const rawValue = row[field];
  if ((typeof rawValue !== "number" && typeof rawValue !== "string") || rawValue === "") {
    throw transferError(`${label}.${field} must be a non-negative safe integer`);
  }
  const value = Number(rawValue);
  if (!Number.isSafeInteger(value) || value < 0) throw transferError(`${label}.${field} must be a non-negative safe integer`);
  return value;
}

function receiptSourceMediaReference(row: HouseholdBackupRow, index: number): MediaReference | null {
  const label = `tables.receipt_sources[${index}]`;
  const descriptorOnly = row.kind === "fixture" || row.kind === "fixture-reference" || row.kind === "manual-entry";
  if (
    descriptorOnly
    && row.media_storage_key == null
    && row.media_content_type == null
    && row.media_size_bytes == null
  ) {
    return null;
  }
  return {
    storageKey: requiredString(row, "media_storage_key", label),
    sha256: requiredString(row, "sha256", label),
    sizeBytes: requiredSize(row, "media_size_bytes", label),
    label,
  };
}

function recoveryPhotoMediaReference(row: HouseholdBackupRow, index: number): MediaReference {
  const label = `tables.receipt_recovery_photos[${index}]`;
  return {
    storageKey: requiredString(row, "media_storage_key", label),
    sha256: requiredString(row, "sha256", label),
    sizeBytes: requiredSize(row, "size_bytes", label),
    label,
  };
}

function stocktakeObservationMediaReference(row: HouseholdBackupRow, index: number): MediaReference {
  const label = `tables.stocktake_observations[${index}]`;
  return {
    storageKey: requiredString(row, "media_storage_key", label),
    sha256: requiredString(row, "sha256", label),
    sizeBytes: requiredSize(row, "size_bytes", label),
    label,
  };
}

export function householdTransferStocktakeObservations(backup: HouseholdTransferBackup): HouseholdBackupRow[] {
  return backup.formatVersion === HOUSEHOLD_TRANSFER_V3_FORMAT_VERSION
    || backup.formatVersion === HOUSEHOLD_TRANSFER_V4_FORMAT_VERSION
    || backup.formatVersion === HOUSEHOLD_TRANSFER_FORMAT_VERSION
    ? backup.tables.stocktake_observations
    : [];
}

function mediaReferences(backup: HouseholdTransferBackup): MediaReference[] {
  const references = [
    ...backup.tables.receipt_sources.map(receiptSourceMediaReference),
    ...backup.tables.receipt_recovery_photos.map(recoveryPhotoMediaReference),
    ...householdTransferStocktakeObservations(backup).map(stocktakeObservationMediaReference),
  ].filter((reference): reference is MediaReference => reference !== null);
  const byStorageKey = new Map<string, MediaReference>();
  for (const reference of references) {
    if (!/^[a-f0-9]{64}$/.test(reference.sha256)) {
      throw transferError(`${reference.label}.sha256 must be a lowercase SHA-256 digest`);
    }
    if (reference.storageKey !== receiptMediaStorageKey(reference.sha256)) {
      throw transferError(`${reference.label}.media_storage_key does not match its SHA-256 digest`);
    }
    const existing = byStorageKey.get(reference.storageKey);
    if (existing && (existing.sha256 !== reference.sha256 || existing.sizeBytes !== reference.sizeBytes)) {
      throw transferError(`${reference.label}.media_storage_key conflicts with another media reference`);
    }
    byStorageKey.set(reference.storageKey, reference);
  }
  return [...byStorageKey.values()].sort((left, right) => left.storageKey.localeCompare(right.storageKey));
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

const HOUSEHOLD_TRANSFER_SERIALIZATION_CHUNK_BYTES = 64 * 1024;
const HOUSEHOLD_TRANSFER_BASE64_INPUT_CHUNK_BYTES = 48 * 1024;

function decodeBase64(value: unknown, label: string): Buffer {
  if (typeof value !== "string" || !value) throw transferError(`${label}.bytesBase64 must be a non-empty string`);
  const buffer = Buffer.from(value, "base64");
  if (buffer.toString("base64") !== value) throw transferError(`${label}.bytesBase64 is not canonical base64`);
  return buffer;
}

function verifyBase64Payload(
  value: unknown,
  label: string,
  expectedSha256: string,
  expectedSizeBytes: number,
): void {
  if (typeof value !== "string" || !value) throw transferError(`${label}.bytesBase64 must be a non-empty string`);
  if (value.length % 4 !== 0) throw transferError(`${label}.bytesBase64 is not canonical base64`);

  const hash = createHash("sha256");
  let sizeBytes = 0;
  for (let offset = 0; offset < value.length; offset += HOUSEHOLD_TRANSFER_SERIALIZATION_CHUNK_BYTES) {
    const end = Math.min(offset + HOUSEHOLD_TRANSFER_SERIALIZATION_CHUNK_BYTES, value.length);
    const encoded = value.slice(offset, end);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded || (end < value.length && encoded.includes("="))) {
      throw transferError(`${label}.bytesBase64 is not canonical base64`);
    }
    sizeBytes += bytes.length;
    hash.update(bytes);
  }

  if (sizeBytes !== expectedSizeBytes) throw transferError(`${label}.sizeBytes does not match embedded bytes`);
  if (hash.digest("hex") !== expectedSha256) throw transferError(`${label}.sha256 does not match embedded bytes`);
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw transferError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

export function householdTransferLogicalBackup(backup: HouseholdTransferBackup): HouseholdBackupV1 {
  return {
    kind: backup.kind,
    formatVersion: 1,
    exportedAt: backup.exportedAt,
    householdId: backup.householdId,
    media: { content: "descriptors_only" },
    recordCounts: backup.recordCounts,
    tables: backup.tables,
  };
}

export function* iterateHouseholdTransferMediaBytes(backup: HouseholdTransferBackup): Generator<HouseholdTransferMediaBytes> {
  const references = mediaReferences(backup);
  const referenceByStorageKey = new Map(references.map((reference) => [reference.storageKey, reference]));
  const seen = new Set<string>();
  const orderedObjects = backup.media.objects.map((object, index) => ({ object, index }))
    .sort((left, right) => left.object.storageKey.localeCompare(right.object.storageKey));
  for (const { object, index } of orderedObjects) {
    const label = `media.objects[${index}]`;
    if (seen.has(object.storageKey)) throw transferError(`${label}.storageKey is duplicated`);
    seen.add(object.storageKey);
    const reference = referenceByStorageKey.get(object.storageKey);
    if (!reference) throw transferError(`${label}.storageKey is not referenced by this household`);
    if (object.sha256 !== reference.sha256) throw transferError(`${label}.sha256 does not match its household reference`);
    if (object.sizeBytes !== reference.sizeBytes) throw transferError(`${label}.sizeBytes does not match its household reference`);
    if (typeof object.bytesBase64 !== "string") {
      throw transferError(`${label}.bytesBase64 must be a string`);
    }
    const bytesBase64 = object.bytesBase64;
    const buffer = decodeBase64(bytesBase64, label);
    if (buffer.length !== object.sizeBytes) throw transferError(`${label}.sizeBytes does not match embedded bytes`);
    if (sha256(buffer) !== object.sha256) throw transferError(`${label}.sha256 does not match embedded bytes`);
    yield { storageKey: object.storageKey, sha256: object.sha256, sizeBytes: object.sizeBytes, buffer };
  }
  if (seen.size !== references.length) throw transferError("media objects do not cover every retained household media reference");
}

export function validateHouseholdTransferMedia(backup: HouseholdTransferBackup): void {
  for (const _object of iterateHouseholdTransferMediaBytes(backup)) {
    // Validate each object without retaining its decoded bytes.
  }
}

function assertExactKeys(value: Record<string, unknown>, expected: readonly string[], label: string): void {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (actual.length !== sortedExpected.length || actual.some((key, index) => key !== sortedExpected[index])) {
    throw transferError(`${label} keys do not match format ${label === "tables" ? "tables" : "record counts"}`);
  }
}

function transferLogicalBackupFromRoot(
  root: Record<string, unknown>,
  expectedHouseholdId: string | undefined,
  tables: Record<string, unknown>,
  recordCounts: Record<string, unknown>,
): HouseholdBackupV1 {
  const logicalTables = Object.fromEntries(
    HOUSEHOLD_BACKUP_TABLES.map((table) => [table, tables[table]]),
  );
  const logicalRecordCounts = Object.fromEntries(
    HOUSEHOLD_BACKUP_TABLES.map((table) => [table, recordCounts[table]]),
  );
  return decodeHouseholdBackup(
    {
      kind: root.kind,
      formatVersion: 1,
      exportedAt: root.exportedAt,
      householdId: root.householdId,
      media: { content: "descriptors_only" },
      recordCounts: logicalRecordCounts,
      tables: logicalTables,
    },
    expectedHouseholdId,
  );
}

function validateStocktakeObservationRows(
  logical: HouseholdBackupV1,
  values: unknown[],
  recordCount: unknown,
): HouseholdBackupRow[] {
  if (!Number.isSafeInteger(recordCount) || Number(recordCount) < 0) {
    throw transferError("recordCounts.stocktake_observations must be a non-negative safe integer");
  }
  if (Number(recordCount) !== values.length) {
    throw transferError("recordCounts.stocktake_observations does not match tables.stocktake_observations");
  }

  const expectedColumns = [...HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS].sort();
  const sessionIds = new Set(
    logical.tables.stocktake_sessions
      .map((row) => row.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const memberIds = new Set(
    logical.tables.members
      .map((row) => row.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const ids = new Set<string>();
  const clientIdentities = new Set<string>();

  return values.map((value, index) => {
    const label = `tables.stocktake_observations[${index}]`;
    const row = asObject(value, label);
    const actualColumns = Object.keys(row).sort();
    if (
      actualColumns.length !== expectedColumns.length
      || actualColumns.some((column, position) => column !== expectedColumns[position])
    ) {
      throw transferError(`${label} columns do not match format v3`);
    }

    const id = requiredString(row, "id", label);
    if (ids.has(id)) throw transferError("tables.stocktake_observations contains a duplicate id");
    ids.add(id);
    if (row.household_id !== logical.householdId) throw transferError(`${label} belongs to another household`);

    const sessionId = requiredString(row, "session_id", label);
    if (!sessionIds.has(sessionId)) throw transferError(`${label}.session_id references data outside this backup`);
    const memberId = requiredString(row, "created_by_member_id", label);
    if (!memberIds.has(memberId)) throw transferError(`${label}.created_by_member_id references data outside this backup`);

    const clientObservationId = requiredString(row, "client_observation_id", label);
    const clientIdentity = `${sessionId}\0${clientObservationId}`;
    if (clientIdentities.has(clientIdentity)) {
      throw transferError("tables.stocktake_observations contains a duplicate session/client observation identity");
    }
    clientIdentities.add(clientIdentity);

    if (!["overview", "perspective", "package", "barcode", "label"].includes(String(row.view_type))) {
      throw transferError(`${label}.view_type is unsupported`);
    }
    requiredString(row, "media_storage_key", label);
    requiredString(row, "original_name", label);
    if (row.content_type !== "image/png" && row.content_type !== "image/jpeg") {
      throw transferError(`${label}.content_type is unsupported`);
    }
    if (requiredSize(row, "size_bytes", label) <= 0) {
      throw transferError(`${label}.size_bytes must be a positive safe integer`);
    }
    const digest = requiredString(row, "sha256", label);
    if (!/^[a-f0-9]{64}$/.test(digest)) throw transferError(`${label}.sha256 must be a lowercase SHA-256 digest`);
    if (row.captured_at !== null && (typeof row.captured_at !== "string" || !row.captured_at)) {
      throw transferError(`${label}.captured_at must be null or a non-empty string`);
    }
    requiredString(row, "created_at", label);
    return row;
  });
}

function decodeMediaObjects(media: Record<string, unknown>): HouseholdTransferMediaObject[] {
  if (!Array.isArray(media.objects)) throw transferError("media.objects must be an array");
  return media.objects.map((value, index) => {
    const object = asObject(value, `media.objects[${index}]`);
    if (typeof object.storageKey !== "string" || !object.storageKey) {
      throw transferError(`media.objects[${index}].storageKey must be a non-empty string`);
    }
    if (typeof object.sha256 !== "string" || !object.sha256) {
      throw transferError(`media.objects[${index}].sha256 must be a non-empty string`);
    }
    if (typeof object.sizeBytes !== "number" || !Number.isSafeInteger(object.sizeBytes) || object.sizeBytes < 0) {
      throw transferError(`media.objects[${index}].sizeBytes must be a non-negative safe integer`);
    }
    if (typeof object.bytesBase64 !== "string") {
      throw transferError(`media.objects[${index}].bytesBase64 must be a string`);
    }
    return {
      storageKey: object.storageKey,
      sha256: object.sha256,
      sizeBytes: object.sizeBytes,
      bytesBase64: object.bytesBase64,
    };
  });
}

function pendingMediaKind(value: string): value is HouseholdTransferPendingMediaKind {
  return value === "receipt_draft_create" || value === "receipt_manual_intake_recover" || value === "receipt_recovery_photo_upload";
}

export function decodeHouseholdTransferPendingMediaObjects(
  input: unknown,
  pendingState: HouseholdTransferPendingState,
): HouseholdTransferPendingMediaObject[] {
  if (!Array.isArray(input)) throw transferError("pendingMedia.objects must be an array");
  const expected = new Map<string, HouseholdTransferPendingMediaKind>();
  for (const operation of pendingState.operations) {
    if (pendingMediaKind(operation.kind)) expected.set(operation.operationId, operation.kind);
  }
  const seen = new Set<string>();
  const objects = input.map((value, index) => {
    const label = `pendingMedia.objects[${index}]`;
    const object = asObject(value, label);
    if (typeof object.operationId !== "string" || !object.operationId) {
      throw transferError(`${label}.operationId must be a non-empty string`);
    }
    if (seen.has(object.operationId)) throw transferError(`${label}.operationId is duplicated`);
    seen.add(object.operationId);
    if (typeof object.kind !== "string" || !pendingMediaKind(object.kind)) {
      throw transferError(`${label}.kind is unsupported`);
    }
    const expectedKind = expected.get(object.operationId);
    if (!expectedKind) throw transferError(`${label}.operationId is not referenced by pending work`);
    if (object.kind !== expectedKind) throw transferError(`${label}.kind does not match its pending operation`);
    if (typeof object.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(object.sha256)) {
      throw transferError(`${label}.sha256 must be a lowercase SHA-256 digest`);
    }
    if (typeof object.sizeBytes !== "number" || !Number.isSafeInteger(object.sizeBytes) || object.sizeBytes <= 0) {
      throw transferError(`${label}.sizeBytes must be a positive safe integer`);
    }
    if (typeof object.bytesBase64 !== "string") {
      throw transferError(`${label}.bytesBase64 must be a string`);
    }
    const bytesBase64 = object.bytesBase64;
    verifyBase64Payload(bytesBase64, label, object.sha256, object.sizeBytes);
    return {
      operationId: object.operationId,
      kind: object.kind,
      sha256: object.sha256,
      sizeBytes: object.sizeBytes,
      bytesBase64,
    };
  });
  if (seen.size !== expected.size) {
    throw transferError("pending media objects do not cover every media-backed pending operation");
  }
  return objects.sort((left, right) => left.operationId.localeCompare(right.operationId));
}

async function queryStocktakeObservations(db: DatabaseSession, householdId: string): Promise<HouseholdBackupRow[]> {
  const columns = HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS.join(",");
  const result = await db.query<{ data: HouseholdBackupRow }>(
    `SELECT to_jsonb(row_data) AS data
       FROM (
         SELECT ${columns}
           FROM stocktake_observations
          WHERE household_id=$1
          ORDER BY session_id,created_at,id
       ) row_data`,
    [householdId],
  );
  return result.rows.map((row) => row.data);
}

async function createHouseholdTransferSnapshot(
  db: Database,
  householdId: string,
  pendingState: HouseholdTransferPendingState,
  exportedAt = new Date(),
  pendingMedia: unknown = [],
): Promise<HouseholdBackupV5> {
  const { logical, stocktakeObservations } = await db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const logical = await exportHouseholdBackupSnapshot(tx, householdId, exportedAt);
    const stocktakeObservations = await queryStocktakeObservations(tx, householdId);
    validateStocktakeObservationRows(logical, stocktakeObservations, stocktakeObservations.length);
    return { logical, stocktakeObservations };
  });
  const tables = {
    ...logical.tables,
    stocktake_observations: stocktakeObservations,
  } as Record<HouseholdTransferTable, HouseholdBackupRow[]>;
  const recordCounts = {
    ...logical.recordCounts,
    stocktake_observations: stocktakeObservations.length,
  } as Record<HouseholdTransferTable, number>;
  return {
    kind: logical.kind,
    formatVersion: HOUSEHOLD_TRANSFER_FORMAT_VERSION,
    exportedAt: logical.exportedAt,
    householdId: logical.householdId,
    media: { content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT, objects: [] },
    pendingState,
    pendingMedia: {
      content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT,
      objects: decodeHouseholdTransferPendingMediaObjects(pendingMedia, pendingState),
    },
    recordCounts,
    tables,
  };
}

async function* readTransferMedia(backup: HouseholdBackupV5, mediaStore: ReceiptMediaStore) {
  for (const reference of mediaReferences(backup)) {
    const buffer = await mediaStore.read(reference.storageKey, reference.sha256);
    if (buffer.length !== reference.sizeBytes) throw transferError(`${reference.label} size does not match retained media`);
    yield { reference, buffer };
  }
}

async function* streamTransferMedia(backup: HouseholdBackupV5, mediaStore: ReceiptMediaStore) {
  for (const reference of mediaReferences(backup)) {
    yield {
      reference,
      chunks: mediaStore.readStream(reference.storageKey, reference.sha256, reference.sizeBytes),
    };
  }
}

async function* encodeBase64Chunks(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let remainder = Buffer.alloc(0);
  for await (const chunk of chunks) {
    let offset = 0;
    if (remainder.length > 0) {
      const needed = 3 - remainder.length;
      if (chunk.length < needed) {
        remainder = Buffer.concat([remainder, chunk]);
        continue;
      }
      const firstGroup = Buffer.allocUnsafe(3);
      remainder.copy(firstGroup);
      chunk.copy(firstGroup, remainder.length, 0, needed);
      yield Buffer.from(firstGroup.toString("base64"), "ascii");
      remainder = Buffer.alloc(0);
      offset = needed;
    }

    const completeLength = Math.floor((chunk.length - offset) / 3) * 3;
    const end = offset + completeLength;
    for (let sliceStart = offset; sliceStart < end; sliceStart += HOUSEHOLD_TRANSFER_BASE64_INPUT_CHUNK_BYTES) {
      const sliceEnd = Math.min(sliceStart + HOUSEHOLD_TRANSFER_BASE64_INPUT_CHUNK_BYTES, end);
      yield Buffer.from(chunk.subarray(sliceStart, sliceEnd).toString("base64"), "ascii");
    }
    if (end < chunk.length) remainder = Buffer.from(chunk.subarray(end));
  }
  if (remainder.length > 0) yield Buffer.from(remainder.toString("base64"), "ascii");
}

export async function exportHouseholdTransferBackup(
  db: Database,
  mediaStore: ReceiptMediaStore,
  householdId: string,
  pendingState: HouseholdTransferPendingState,
  exportedAt = new Date(),
  pendingMedia: unknown = [],
): Promise<HouseholdBackupV5> {
  const backup = await createHouseholdTransferSnapshot(db, householdId, pendingState, exportedAt, pendingMedia);
  for await (const { reference, buffer } of readTransferMedia(backup, mediaStore)) {
    backup.media.objects.push({
      storageKey: reference.storageKey,
      sha256: reference.sha256,
      sizeBytes: reference.sizeBytes,
      bytesBase64: buffer.toString("base64"),
    });
  }
  return backup;
}

function* jsonBytes(value: unknown): Generator<Buffer> {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw transferError("Transfer archive contains a value that cannot be serialized");

  for (let offset = 0; offset < serialized.length;) {
    let end = Math.min(offset + HOUSEHOLD_TRANSFER_SERIALIZATION_CHUNK_BYTES, serialized.length);
    if (end < serialized.length) {
      const previous = serialized.charCodeAt(end - 1);
      const next = serialized.charCodeAt(end);
      if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
    }
    yield Buffer.from(serialized.slice(offset, end), "utf8");
    offset = end;
  }
}

function* jsonArrayBytes(values: readonly unknown[]): Generator<Buffer> {
  yield Buffer.from("[");
  for (const [index, value] of values.entries()) {
    if (index > 0) yield Buffer.from(",");
    yield* jsonBytes(value);
  }
  yield Buffer.from("]");
}

function* pendingMediaObjectBytes(
  object: HouseholdBackupV5["pendingMedia"]["objects"][number],
): Generator<Buffer> {
  const header = JSON.stringify({
    operationId: object.operationId,
    kind: object.kind,
    sha256: object.sha256,
    sizeBytes: object.sizeBytes,
  });
  yield Buffer.from(`${header.slice(0, -1)},"bytesBase64":"`, "utf8");
  for (let offset = 0; offset < object.bytesBase64.length; offset += HOUSEHOLD_TRANSFER_SERIALIZATION_CHUNK_BYTES) {
    yield Buffer.from(
      object.bytesBase64.slice(offset, offset + HOUSEHOLD_TRANSFER_SERIALIZATION_CHUNK_BYTES),
      "ascii",
    );
  }
  yield Buffer.from('"}');
}

function* pendingMediaArrayBytes(
  objects: readonly HouseholdBackupV5["pendingMedia"]["objects"][number][],
): Generator<Buffer> {
  yield Buffer.from("[");
  for (const [index, object] of objects.entries()) {
    if (index > 0) yield Buffer.from(",");
    yield* pendingMediaObjectBytes(object);
  }
  yield Buffer.from("]");
}

// Keep the V5 wire format byte-for-byte compatible with JSON.stringify(backup),
// while retaining only the current media chunk and one encoded slice at a time.
export async function* streamHouseholdTransferBackup(
  db: Database,
  mediaStore: ReceiptMediaStore,
  householdId: string,
  pendingState: HouseholdTransferPendingState,
  exportedAt = new Date(),
  pendingMedia: unknown = [],
): AsyncGenerator<Buffer> {
  const backup = await createHouseholdTransferSnapshot(db, householdId, pendingState, exportedAt, pendingMedia);
  const { kind, formatVersion, householdId: owner, media, pendingState: pending, recordCounts, tables } = backup;
  yield Buffer.from(JSON.stringify({ kind, formatVersion, exportedAt: backup.exportedAt, householdId: owner }).slice(0, -1));
  yield Buffer.from(`,"media":{"content":${JSON.stringify(media.content)},"objects":[`);
  let first = true;
  for await (const { reference, chunks } of streamTransferMedia(backup, mediaStore)) {
    if (!first) yield Buffer.from(",");
    first = false;
    const { storageKey, sha256, sizeBytes } = reference;
    yield Buffer.from(JSON.stringify({ storageKey, sha256, sizeBytes }).slice(0, -1) + ',"bytesBase64":"');
    for await (const encoded of encodeBase64Chunks(chunks)) yield encoded;
    yield Buffer.from('"}');
  }
  yield Buffer.from(']},"pendingState":');
  yield* jsonBytes(pending);
  yield Buffer.from(`,"pendingMedia":{"content":${JSON.stringify(backup.pendingMedia.content)},"objects":`);
  yield* pendingMediaArrayBytes(backup.pendingMedia.objects);
  yield Buffer.from('},"recordCounts":');
  yield* jsonBytes(recordCounts);
  yield Buffer.from(',"tables":{');
  for (const [index, [table, rows]] of Object.entries(tables).entries()) {
    if (index > 0) yield Buffer.from(",");
    yield Buffer.from(`${JSON.stringify(table)}:`);
    yield* jsonArrayBytes(rows);
  }
  yield Buffer.from("}}");
}

export function decodeHouseholdTransferBackup(input: unknown, expectedHouseholdId?: string): HouseholdTransferBackup {
  const root = asObject(input, "backup");
  if (root.kind !== HOUSEHOLD_BACKUP_KIND) throw transferError("kind is unsupported");
  if (
    root.formatVersion !== HOUSEHOLD_TRANSFER_V2_FORMAT_VERSION
    && root.formatVersion !== HOUSEHOLD_TRANSFER_V3_FORMAT_VERSION
    && root.formatVersion !== HOUSEHOLD_TRANSFER_V4_FORMAT_VERSION
    && root.formatVersion !== HOUSEHOLD_TRANSFER_FORMAT_VERSION
  ) {
    throw transferError("formatVersion is unsupported");
  }
  const media = asObject(root.media, "media");
  if (media.content !== HOUSEHOLD_TRANSFER_MEDIA_CONTENT) throw transferError("media content mode is unsupported");
  const objects = decodeMediaObjects(media);
  const tables = asObject(root.tables, "tables");
  const recordCounts = asObject(root.recordCounts, "recordCounts");

  if (root.formatVersion === HOUSEHOLD_TRANSFER_V2_FORMAT_VERSION) {
    assertExactKeys(tables, HOUSEHOLD_BACKUP_TABLES, "tables");
    assertExactKeys(recordCounts, HOUSEHOLD_BACKUP_TABLES, "recordCounts");
    const logical = transferLogicalBackupFromRoot(root, expectedHouseholdId, tables, recordCounts);
    const backup: HouseholdBackupV2 = {
      kind: logical.kind,
      formatVersion: HOUSEHOLD_TRANSFER_V2_FORMAT_VERSION,
      exportedAt: logical.exportedAt,
      householdId: logical.householdId,
      media: { content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT, objects },
      recordCounts: logical.recordCounts,
      tables: logical.tables,
    };
    validateHouseholdTransferMedia(backup);
    return backup;
  }

  assertExactKeys(tables, HOUSEHOLD_TRANSFER_TABLES, "tables");
  assertExactKeys(recordCounts, HOUSEHOLD_TRANSFER_TABLES, "recordCounts");
  const logical = transferLogicalBackupFromRoot(root, expectedHouseholdId, tables, recordCounts);
  const rawObservations = tables.stocktake_observations;
  if (!Array.isArray(rawObservations)) throw transferError("tables.stocktake_observations must be an array");
  const stocktakeObservations = validateStocktakeObservationRows(
    logical,
    rawObservations,
    recordCounts.stocktake_observations,
  );
  const common: Omit<HouseholdBackupV3, "formatVersion"> = {
    kind: logical.kind,
    exportedAt: logical.exportedAt,
    householdId: logical.householdId,
    media: { content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT, objects },
    recordCounts: {
      ...logical.recordCounts,
      stocktake_observations: stocktakeObservations.length,
    } as Record<HouseholdTransferTable, number>,
    tables: {
      ...logical.tables,
      stocktake_observations: stocktakeObservations,
    } as Record<HouseholdTransferTable, HouseholdBackupRow[]>,
  };
  if (root.formatVersion === HOUSEHOLD_TRANSFER_V3_FORMAT_VERSION) {
    const backup: HouseholdBackupV3 = {
      ...common,
      formatVersion: HOUSEHOLD_TRANSFER_V3_FORMAT_VERSION,
    };
    validateHouseholdTransferMedia(backup);
    return backup;
  }
  let pendingState: HouseholdTransferPendingState;
  try {
    pendingState = decodeHouseholdTransferPendingState(root.pendingState);
  } catch (error) {
    throw transferError(error instanceof Error ? error.message : "pendingState is invalid");
  }
  if (root.formatVersion === HOUSEHOLD_TRANSFER_V4_FORMAT_VERSION) {
    if (pendingState.operations.some((operation) => pendingMediaKind(operation.kind))) {
      throw transferError("format 4 cannot restore media-backed pending operations without pending media bytes");
    }
    const backup: HouseholdBackupV4 = {
      ...common,
      formatVersion: HOUSEHOLD_TRANSFER_V4_FORMAT_VERSION,
      pendingState,
    };
    validateHouseholdTransferMedia(backup);
    return backup;
  }
  const pendingMedia = asObject(root.pendingMedia, "pendingMedia");
  if (pendingMedia.content !== HOUSEHOLD_TRANSFER_MEDIA_CONTENT) {
    throw transferError("pendingMedia content mode is unsupported");
  }
  const backup: HouseholdBackupV5 = {
    ...common,
    formatVersion: HOUSEHOLD_TRANSFER_FORMAT_VERSION,
    pendingState,
    pendingMedia: {
      content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT,
      objects: decodeHouseholdTransferPendingMediaObjects(pendingMedia.objects, pendingState),
    },
  };
  validateHouseholdTransferMedia(backup);
  return backup;
}

export function householdTransferPendingState(
  backup: HouseholdTransferBackup,
  expectedMemberId?: string,
): HouseholdTransferPendingState | null {
  if (
    backup.formatVersion !== HOUSEHOLD_TRANSFER_V4_FORMAT_VERSION
    && backup.formatVersion !== HOUSEHOLD_TRANSFER_FORMAT_VERSION
  ) return null;
  if (expectedMemberId && backup.pendingState.memberId !== expectedMemberId) {
    throw transferError("pendingState belongs to another member");
  }
  return backup.pendingState;
}

export function householdTransferPendingMedia(
  backup: HouseholdTransferBackup,
  expectedMemberId?: string,
): HouseholdTransferPendingMediaObject[] {
  if (backup.formatVersion !== HOUSEHOLD_TRANSFER_FORMAT_VERSION) return [];
  if (expectedMemberId && backup.pendingState.memberId !== expectedMemberId) {
    throw transferError("pendingMedia belongs to another member");
  }
  return backup.pendingMedia.objects;
}

export function householdTransferBackupSummary(backup: HouseholdTransferBackup) {
  return {
    kind: backup.kind,
    formatVersion: backup.formatVersion,
    householdId: backup.householdId,
    exportedAt: backup.exportedAt,
    media: {
      content: backup.media.content,
      objectCount: backup.media.objects.length,
      totalBytes: backup.media.objects.reduce((total, object) => total + object.sizeBytes, 0),
    },
    recordCounts: backup.recordCounts,
    totalRecords: Object.values(backup.recordCounts).reduce((total, count) => total + count, 0),
  };
}
