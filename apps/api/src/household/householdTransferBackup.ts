import { receiptOriginalDigest } from "@groceries/contracts";
import { invalidReviewReferences, reviewSql, reviewStreamRow, reviewTables, validateStocktakeReview, type ReviewTable } from "./stocktakeTransfer.js";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import type { Database, DatabaseCursor, DatabaseSession } from "../db/client.js";
import type { ReceiptMediaStore } from "../receipts/receiptMediaStore.js";
import { receiptMediaStorageKey } from "../receipts/receiptMediaIntegrity.js";
import {
  decodeHouseholdBackup,
  exportHouseholdBackupSnapshot,
  HOUSEHOLD_BACKUP_KIND,
  HOUSEHOLD_BACKUP_TABLES,
  openHouseholdBackupStreamSnapshot,
  projectHouseholdBackupV1Row,
  type HouseholdBackupRow,
  type HouseholdBackupTable,
  type HouseholdBackupV1,
} from "./householdBackup.js";
import {
  decodeHouseholdTransferPendingState,
  type HouseholdTransferPendingState,
} from "./householdTransferPendingState.js";
import {
  HouseholdTransferJsonBudget,
  StagedRetainedMediaPayload,
  streamStagedRetainedMedia,
} from "./householdTransferImportJson.js";
import { assertTransferSizeLimit, type HouseholdTransferImportReader } from "./householdTransferStoreShared.js";

const HOUSEHOLD_TRANSFER_V2_FORMAT_VERSION = 2;
const HOUSEHOLD_TRANSFER_V3_FORMAT_VERSION = 3;
const HOUSEHOLD_TRANSFER_V4_FORMAT_VERSION = 4;
const HOUSEHOLD_TRANSFER_V5_FORMAT_VERSION = 5;
const HOUSEHOLD_TRANSFER_V6_FORMAT_VERSION = 6;
export const HOUSEHOLD_TRANSFER_FORMAT_VERSION = 7;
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
type LegacyTransferTable =
  | HouseholdBackupTable
  | typeof HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE;
const LEGACY_TRANSFER_TABLES = Object.freeze([
  ...HOUSEHOLD_BACKUP_TABLES,
  HOUSEHOLD_TRANSFER_STOCKTAKE_OBSERVATION_TABLE,
] as const);

export interface HouseholdTransferMediaObject {
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  bytesBase64: string | StagedRetainedMediaPayload;
}

export type HouseholdTransferPendingMediaKind = "receipt_native_create" | "receipt_draft_create" | "receipt_manual_intake_recover" | "receipt_recovery_photo_upload";

export interface HouseholdTransferPendingMediaObject {
  operationId: string;
  kind: HouseholdTransferPendingMediaKind;
  sha256: string;
  sizeBytes: number;
  bytesBase64: string | StagedRetainedMediaPayload;
}

export interface HouseholdTransferPendingMediaDescriptor {
  operationId: string;
  kind: HouseholdTransferPendingMediaKind;
  sha256: string;
  sizeBytes: number;
  archiveRange: { start: number; end: number };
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
  recordCounts: Record<LegacyTransferTable, number>;
  tables: Record<LegacyTransferTable, HouseholdBackupRow[]>;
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
  recordCounts: Record<LegacyTransferTable, number>;
  tables: Record<LegacyTransferTable, HouseholdBackupRow[]>;
}

export interface HouseholdBackupV5 {
  kind: typeof HOUSEHOLD_BACKUP_KIND;
  formatVersion: typeof HOUSEHOLD_TRANSFER_V5_FORMAT_VERSION;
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
  recordCounts: Record<LegacyTransferTable, number>;
  tables: Record<LegacyTransferTable, HouseholdBackupRow[]>;
}

export const HOUSEHOLD_TRANSFER_TABLES = Object.freeze([
  ...LEGACY_TRANSFER_TABLES, ...reviewTables,
] as const);
export type HouseholdTransferTable = typeof HOUSEHOLD_TRANSFER_TABLES[number];

export interface HouseholdBackupV6 extends Omit<HouseholdBackupV5, "formatVersion"> {
  formatVersion: typeof HOUSEHOLD_TRANSFER_V6_FORMAT_VERSION;
  recordCounts: Record<HouseholdTransferTable, number>;
  tables: Record<HouseholdTransferTable, HouseholdBackupRow[]>;
}

export interface HouseholdBackupV7 extends Omit<HouseholdBackupV6, "formatVersion"> {
  formatVersion: typeof HOUSEHOLD_TRANSFER_FORMAT_VERSION;
  departedMemberIds: string[];
}

export type HouseholdTransferBackup = HouseholdBackupV2 | HouseholdBackupV3 | HouseholdBackupV4 | HouseholdBackupV5 | HouseholdBackupV6 | HouseholdBackupV7;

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

type HouseholdTransferMediaReferenceRow = Record<string, unknown> & {
  storage_key: string | null;
  sha256: string | null;
  size_bytes: number | string | null;
  label: string;
};

interface HouseholdTransferStreamSnapshot {
  recordCounts: Record<HouseholdTransferTable, number>;
  tableCursors: Record<HouseholdTransferTable, DatabaseCursor<{ data: HouseholdBackupRow }>>;
  close(): Promise<void>;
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
  return "stocktake_observations" in backup.tables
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

const HOUSEHOLD_TRANSFER_SERIALIZATION_CHUNK_BYTES = 64 * 1024;
const HOUSEHOLD_TRANSFER_BASE64_INPUT_CHUNK_BYTES = 48 * 1024;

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

function verifyMediaPayload(
  value: unknown,
  label: string,
  expectedSha256: string,
  expectedSizeBytes: number,
): asserts value is string | StagedRetainedMediaPayload {
  if (typeof value === "string") {
    verifyBase64Payload(value, label, expectedSha256, expectedSizeBytes);
    return;
  }
  if (!(value instanceof StagedRetainedMediaPayload)) {
    throw transferError(`${label}.bytesBase64 must be an embedded or staged media payload`);
  }
  if (
    !Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end)
    || value.start < 0 || value.end <= value.start
  ) {
    throw transferError(`${label}.bytesBase64 has an invalid archive range`);
  }
  if (value.sizeBytes !== expectedSizeBytes) {
    throw transferError(`${label}.sizeBytes does not match embedded bytes`);
  }
  if (value.sha256 !== expectedSha256) {
    throw transferError(`${label}.sha256 does not match embedded bytes`);
  }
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

function* iterateVerifiedMediaObjects(backup: HouseholdTransferBackup): Generator<HouseholdTransferMediaObject> {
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
    verifyMediaPayload(object.bytesBase64, label, object.sha256, object.sizeBytes);
    yield object;
  }
  if (seen.size !== references.length) throw transferError("media objects do not cover every retained household media reference");
}

export function* iterateHouseholdTransferMediaBytes(backup: HouseholdTransferBackup): Generator<HouseholdTransferMediaBytes> {
  for (const object of iterateVerifiedMediaObjects(backup)) {
    if (typeof object.bytesBase64 !== "string") {
      throw transferError("Staged media must be persisted through the streaming import path");
    }
    yield {
      storageKey: object.storageKey,
      sha256: object.sha256,
      sizeBytes: object.sizeBytes,
      buffer: Buffer.from(object.bytesBase64, "base64"),
    };
  }
}

export function validateHouseholdTransferMedia(backup: HouseholdTransferBackup): void {
  for (const _object of iterateVerifiedMediaObjects(backup)) {
    // Validate each object in bounded slices before materializing any media for persistence.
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

interface StocktakeObservationValidationContext {
  householdId: string;
  sessionIds?: Set<string>;
  memberIds?: Set<string>;
  ids?: Set<string>;
  clientIdentities?: Set<string>;
}

function stocktakeObservationValidationContext(
  logical: HouseholdBackupV1,
  checkDuplicates = true,
): StocktakeObservationValidationContext {
  return {
    householdId: logical.householdId,
    sessionIds: new Set(
      logical.tables.stocktake_sessions
        .map((row) => row.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
    memberIds: new Set(
      logical.tables.members
        .map((row) => row.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
    ids: checkDuplicates ? new Set<string>() : undefined,
    clientIdentities: checkDuplicates ? new Set<string>() : undefined,
  };
}

function validateStocktakeObservationRow(
  value: unknown,
  index: number,
  context: StocktakeObservationValidationContext,
): HouseholdBackupRow {
  const expectedColumns = [...HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS].sort();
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
  if (context.ids?.has(id)) throw transferError("tables.stocktake_observations contains a duplicate id");
  context.ids?.add(id);
  if (row.household_id !== context.householdId) throw transferError(`${label} belongs to another household`);

  const sessionId = requiredString(row, "session_id", label);
  if (context.sessionIds && !context.sessionIds.has(sessionId)) {
    throw transferError(`${label}.session_id references data outside this backup`);
  }
  const memberId = requiredString(row, "created_by_member_id", label);
  if (context.memberIds && !context.memberIds.has(memberId)) {
    throw transferError(`${label}.created_by_member_id references data outside this backup`);
  }

  const clientObservationId = requiredString(row, "client_observation_id", label);
  const clientIdentity = `${sessionId}\0${clientObservationId}`;
  if (context.clientIdentities?.has(clientIdentity)) {
    throw transferError("tables.stocktake_observations contains a duplicate session/client observation identity");
  }
  context.clientIdentities?.add(clientIdentity);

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

  const context = stocktakeObservationValidationContext(logical);
  return values.map((value, index) => validateStocktakeObservationRow(value, index, context));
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
    const bytesBase64 = object.bytesBase64;
    if (typeof bytesBase64 !== "string" && !(bytesBase64 instanceof StagedRetainedMediaPayload)) {
      throw transferError(`media.objects[${index}].bytesBase64 must be an embedded or staged media payload`);
    }
    return {
      storageKey: object.storageKey,
      sha256: object.sha256,
      sizeBytes: object.sizeBytes,
      bytesBase64,
    };
  });
}

function pendingMediaKind(value: string): value is HouseholdTransferPendingMediaKind {
  return value === "receipt_draft_create" || value === "receipt_native_create" || value === "receipt_manual_intake_recover" || value === "receipt_recovery_photo_upload";
}

export function decodeHouseholdTransferPendingMediaObjects(
  input: unknown,
  pendingState: HouseholdTransferPendingState,
): HouseholdTransferPendingMediaObject[] {
  if (!Array.isArray(input)) throw transferError("pendingMedia.objects must be an array");
  const expected = new Map<string, HouseholdTransferPendingMediaKind>();
  const originals = new Map<string, string>();
  for (const operation of pendingState.operations) {
    if (!pendingMediaKind(operation.kind)) continue;
    expected.set(operation.operationId, operation.kind);
    const uri = JSON.parse(operation.payloadJson)?.uri;
    const digest = typeof uri === "string" && operation.kind !== "receipt_recovery_photo_upload" && receiptOriginalDigest(uri);
    if (digest) {
      const key = `original:${operation.operationId}`;
      if (pendingState.operations.some(o => o.operationId === key)) throw transferError("Duplicate original media identity");
      originals.set(key, digest);
      expected.set(key, operation.kind);
    }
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
    if (originals.has(object.operationId)) {
      if (originals.get(object.operationId) !== object.sha256) throw transferError("Pending HEIC original digest mismatch");
    } else if (object.kind === "receipt_native_create" || object.kind === "receipt_manual_intake_recover") {
      const operation = pendingState.operations.find((entry) => entry.operationId === object.operationId);
      const submission = operation && JSON.parse(operation.payloadJson).nativeSubmission;
      if ((object.kind === "receipt_native_create" || submission !== undefined)
        && (submission?.imageSha256 !== object.sha256 || submission.imageSizeBytes !== object.sizeBytes)) {
        throw transferError(`${label} does not match native receipt evidence`);
      }
    }
    const bytesBase64 = object.bytesBase64;
    verifyMediaPayload(bytesBase64, label, object.sha256, object.sizeBytes);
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

async function readDepartures(db: DatabaseSession, householdId: string, exporter: string) {
  const { rows } = await db.query<{ member_id: string }>(
    "SELECT member_id FROM household_departures WHERE household_id=$1 ORDER BY member_id", [householdId],
  );
  if (rows.some(row => row.member_id === exporter)) throw transferError("Exporting member has left");
  return rows.map(row => row.member_id);
}

export function validateDepartures(value: unknown, memberships: HouseholdBackupRow[], exporter: string): string[] {
  if (!Array.isArray(value)) throw transferError("departedMemberIds must be an array");
  const remaining = new Set(memberships.map(row => row.member_id));
  for (const id of value) {
    if (typeof id !== "string" || id === exporter || !remaining.delete(id)) {
      throw transferError("Invalid or duplicate departed member");
    }
  }
  return value;
}

async function createHouseholdTransferSnapshot(
  db: Database,
  householdId: string,
  pendingState: HouseholdTransferPendingState,
  exportedAt = new Date(),
  pendingMedia: unknown = [],
): Promise<HouseholdBackupV7> {
  const { logical, stocktakeObservations, proposals, items, departedMemberIds } = await db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const logical = await exportHouseholdBackupSnapshot(tx, householdId, exportedAt, true);
    const stocktakeObservations = await queryStocktakeObservations(tx, householdId);
    validateStocktakeObservationRows(logical, stocktakeObservations, stocktakeObservations.length);
    const read = async (table: ReviewTable) =>
      (await tx.query<{ data: HouseholdBackupRow }>(reviewSql(table), [householdId])).rows.map(row => row.data);
    const proposals = await read("stocktake_photo_proposals");
    const items = await read("stocktake_found_items");
    const departedMemberIds = await readDepartures(tx, householdId, pendingState.memberId);
    return { logical, stocktakeObservations, proposals, items, departedMemberIds };
  });
  const tables = {
    ...logical.tables,
    stocktake_observations: stocktakeObservations,
    stocktake_photo_proposals: proposals,
    stocktake_found_items: items,
  };
  const recordCounts = {
    ...logical.recordCounts,
    stocktake_observations: stocktakeObservations.length,
    stocktake_photo_proposals: proposals.length,
    stocktake_found_items: items.length,
  };
  validateStocktakeReview(householdId, tables, recordCounts);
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
    departedMemberIds,
    recordCounts,
    tables,
  };
}

const HOUSEHOLD_TRANSFER_MEDIA_REFERENCE_SQL = `
  SELECT storage_key, sha256, size_bytes, label
    FROM (
      SELECT media_storage_key AS storage_key,
             sha256,
             media_size_bytes AS size_bytes,
             'tables.receipt_sources' AS label
        FROM receipt_sources
       WHERE household_id=$1
         AND NOT (
           kind IN ('fixture', 'fixture-reference', 'manual-entry')
           AND media_storage_key IS NULL
           AND media_content_type IS NULL
           AND media_size_bytes IS NULL
         )
      UNION ALL
      SELECT media_storage_key AS storage_key,
             sha256,
             size_bytes,
             'tables.receipt_recovery_photos' AS label
        FROM receipt_recovery_photos
       WHERE household_id=$1
      UNION ALL
      SELECT media_storage_key AS storage_key,
             sha256,
             size_bytes,
             'tables.stocktake_observations' AS label
        FROM stocktake_observations
       WHERE household_id=$1
    ) media_references
   ORDER BY storage_key COLLATE "C", label`;

async function openHouseholdTransferStreamSnapshot(
  tx: DatabaseSession,
  householdId: string,
  expectedMediaReferences: readonly MediaReference[],
  signal?: AbortSignal,
): Promise<HouseholdTransferStreamSnapshot> {
  signal?.throwIfAborted();
  if (!tx.openCursor) throw new Error("Database session does not support streaming cursors");
  await assertHouseholdTransferMediaReferencesMatch(tx, householdId, expectedMediaReferences, signal);
  const householdSnapshot = await openHouseholdBackupStreamSnapshot(tx, householdId, signal, true);
  const cursors: DatabaseCursor<{ data: HouseholdBackupRow }>[] = [];
  try {
    signal?.throwIfAborted();
    const stocktakeCountResult = await tx.query<{ count: string | number }>(
      "SELECT COUNT(*)::text AS count FROM stocktake_observations WHERE household_id=$1",
      [householdId],
    );
    signal?.throwIfAborted();
    if (stocktakeCountResult.rows.length !== 1) {
      throw transferError("recordCounts.stocktake_observations could not be calculated");
    }
    const stocktakeCount = Number(stocktakeCountResult.rows[0]?.count);
    if (!Number.isSafeInteger(stocktakeCount) || stocktakeCount < 0) {
      throw transferError("recordCounts.stocktake_observations must be a non-negative safe integer");
    }

    const invalidStocktakeReferences = await tx.query<{ count: string | number }>(
      `SELECT COUNT(*)::text AS count
         FROM stocktake_observations observations
         LEFT JOIN stocktake_sessions sessions
           ON sessions.id=observations.session_id
          AND sessions.household_id=observations.household_id
         LEFT JOIN household_memberships memberships
           ON memberships.member_id=observations.created_by_member_id
          AND memberships.household_id=observations.household_id
        WHERE observations.household_id=$1
          AND (sessions.id IS NULL OR memberships.member_id IS NULL)`,
      [householdId],
    );
    signal?.throwIfAborted();
    const invalidReferenceCount = Number(invalidStocktakeReferences.rows[0]?.count);
    if (!Number.isSafeInteger(invalidReferenceCount) || invalidReferenceCount < 0) {
      throw transferError("Stocktake observation references could not be validated");
    }
    if (invalidReferenceCount > 0) {
      throw transferError("tables.stocktake_observations references data outside this backup");
    }

    if (await invalidReviewReferences(tx, householdId)) {
      throw transferError("Stocktake review references data outside this backup or a conflicting group");
    }
    const stocktakeCursor = await tx.openCursor<{ data: HouseholdBackupRow }>(
      `SELECT to_jsonb(row_data) AS data
         FROM (
           SELECT ${HOUSEHOLD_TRANSFER_V3_STOCKTAKE_OBSERVATION_COLUMNS.join(",")}
             FROM stocktake_observations
            WHERE household_id=$1
            ORDER BY session_id,created_at,id
         ) row_data`,
      [householdId],
      { batchSize: 64 },
    );
    cursors.push(stocktakeCursor);
    const openReview = async (table: ReviewTable) => {
      signal?.throwIfAborted();
      const result = await tx.query<{ count: string }>(reviewSql(table, true), [householdId]);
      const count = Number(result.rows[0]?.count);
      if (!Number.isSafeInteger(count) || count < 0) throw transferError(`Invalid count for ${table}`);
      const cursor = await tx.openCursor!<{ data: HouseholdBackupRow }>(reviewSql(table), [householdId], { batchSize: 64 });
      cursors.push(cursor);
      return { cursor, count };
    };
    const proposals = await openReview("stocktake_photo_proposals");
    const items = await openReview("stocktake_found_items");
    signal?.throwIfAborted();
    const tableCursors: Record<HouseholdTransferTable, DatabaseCursor<{ data: HouseholdBackupRow }>> = {
      ...householdSnapshot.tableCursors,
      stocktake_observations: stocktakeCursor,
      stocktake_photo_proposals: proposals.cursor,
      stocktake_found_items: items.cursor,
    };
    const recordCounts: Record<HouseholdTransferTable, number> = {
      ...householdSnapshot.recordCounts,
      stocktake_observations: stocktakeCount,
      stocktake_photo_proposals: proposals.count,
      stocktake_found_items: items.count,
    };

    let closePromise: Promise<void> | undefined;
    return {
      recordCounts,
      tableCursors,
      close() {
        closePromise ??= (async () => {
          const failures: unknown[] = [];
          for (const close of [...cursors.map(cursor => () => cursor.close()), householdSnapshot.close]) {
            try {
              await close();
            } catch (error) {
              failures.push(error);
            }
          }
          if (failures.length === 1) throw failures[0];
          if (failures.length > 1) {
            throw new AggregateError(failures, "Household transfer snapshot cursors could not be closed");
          }
        })();
        return closePromise;
      },
    };
  } catch (error) {
    const failures: unknown[] = [error];
    for (const stocktakeCursor of cursors) {
      try {
        await stocktakeCursor.close();
      } catch (closeError) {
        failures.push(closeError);
      }
    }
    try {
      await householdSnapshot.close();
    } catch (closeError) {
      failures.push(closeError);
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "Household transfer snapshot initialization and cleanup failed");
    }
    throw error;
  }
}

async function* readTransferMedia(backup: HouseholdBackupV7, mediaStore: ReceiptMediaStore) {
  for (const reference of mediaReferences(backup)) {
    const buffer = await mediaStore.read(reference.storageKey, reference.sha256);
    if (buffer.length !== reference.sizeBytes) throw transferError(`${reference.label} size does not match retained media`);
    yield { reference, buffer };
  }
}

function mediaReferenceFromRow(row: HouseholdTransferMediaReferenceRow): MediaReference {
  const reference: MediaReference = {
    storageKey: requiredString(row, "storage_key", row.label),
    sha256: requiredString(row, "sha256", row.label),
    sizeBytes: requiredSize(row, "size_bytes", row.label),
    label: row.label,
  };
  if (!/^[a-f0-9]{64}$/.test(reference.sha256)) {
    throw transferError(`${reference.label}.sha256 must be a lowercase SHA-256 digest`);
  }
  if (reference.storageKey !== receiptMediaStorageKey(reference.sha256)) {
    throw transferError(`${reference.label}.media_storage_key does not match its SHA-256 digest`);
  }
  return reference;
}

async function* uniqueMediaReferences(
  cursor: DatabaseCursor<HouseholdTransferMediaReferenceRow>,
  signal?: AbortSignal,
): AsyncGenerator<MediaReference> {
  let previous: MediaReference | undefined;
  for await (const row of cursor) {
    signal?.throwIfAborted();
    const reference = mediaReferenceFromRow(row);
    if (previous?.storageKey === reference.storageKey) {
      if (previous.sha256 !== reference.sha256 || previous.sizeBytes !== reference.sizeBytes) {
        throw transferError(`${reference.label}.media_storage_key conflicts with another media reference`);
      }
      continue;
    }
    previous = reference;
    yield reference;
  }
}

async function readHouseholdTransferMediaReferences(
  db: Database,
  householdId: string,
  budget: HouseholdTransferJsonBudget,
  signal?: AbortSignal,
): Promise<MediaReference[]> {
  return db.transaction(async (tx) => {
    signal?.throwIfAborted();
    await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    if (!tx.openCursor) throw new Error("Database session does not support streaming cursors");
    const cursor = await tx.openCursor<HouseholdTransferMediaReferenceRow>(
      HOUSEHOLD_TRANSFER_MEDIA_REFERENCE_SQL,
      [householdId],
      { batchSize: 64 },
    );
    const references: MediaReference[] = [];
    let failed = false;
    let failure: unknown;
    try {
      for await (const reference of uniqueMediaReferences(cursor, signal)) {
        budget.accountValue({
          storageKey: reference.storageKey,
          sha256: reference.sha256,
          sizeBytes: reference.sizeBytes,
          bytesBase64: "",
        }, 3);
        references.push(reference);
      }
      return references;
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      try {
        await cursor.close();
      } catch (closeError) {
        if (failed) {
          throw new AggregateError([failure, closeError], "Household transfer media manifest read and cursor cleanup failed");
        }
        throw closeError;
      }
    }
  });
}

async function assertHouseholdTransferMediaReferencesMatch(
  tx: DatabaseSession,
  householdId: string,
  expected: readonly MediaReference[],
  signal?: AbortSignal,
): Promise<void> {
  if (!tx.openCursor) throw new Error("Database session does not support streaming cursors");
  const cursor = await tx.openCursor<HouseholdTransferMediaReferenceRow>(
    HOUSEHOLD_TRANSFER_MEDIA_REFERENCE_SQL,
    [householdId],
    { batchSize: 64 },
  );
  let index = 0;
  let failed = false;
  let failure: unknown;
  try {
    for await (const reference of uniqueMediaReferences(cursor, signal)) {
      const previous = expected[index];
      if (
        !previous ||
        previous.storageKey !== reference.storageKey ||
        previous.sha256 !== reference.sha256 ||
        previous.sizeBytes !== reference.sizeBytes
      ) {
        throw transferError("retained media references changed during export");
      }
      index += 1;
    }
    if (index !== expected.length) {
      throw transferError("retained media references changed during export");
    }
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    try {
      await cursor.close();
    } catch (closeError) {
      if (failed) {
        throw new AggregateError([failure, closeError], "Household transfer media manifest validation and cursor cleanup failed");
      }
      throw closeError;
    }
  }
}

async function* streamTransferMedia(
  references: readonly MediaReference[],
  mediaStore: ReceiptMediaStore,
  signal?: AbortSignal,
) {
  for (const reference of references) {
    signal?.throwIfAborted();
    yield {
      reference,
      chunks: mediaStore.readStream(reference.storageKey, reference.sha256, reference.sizeBytes, signal),
    };
  }
}

async function* encodeBase64Chunks(chunks: AsyncIterable<Buffer>, signal?: AbortSignal): AsyncGenerator<Buffer> {
  let remainder = Buffer.alloc(0);
  for await (const chunk of chunks) {
    signal?.throwIfAborted();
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
      signal?.throwIfAborted();
      yield Buffer.from(firstGroup.toString("base64"), "ascii");
      remainder = Buffer.alloc(0);
      offset = needed;
    }

    const completeLength = Math.floor((chunk.length - offset) / 3) * 3;
    const end = offset + completeLength;
    for (let sliceStart = offset; sliceStart < end; sliceStart += HOUSEHOLD_TRANSFER_BASE64_INPUT_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const sliceEnd = Math.min(sliceStart + HOUSEHOLD_TRANSFER_BASE64_INPUT_CHUNK_BYTES, end);
      yield Buffer.from(chunk.subarray(sliceStart, sliceEnd).toString("base64"), "ascii");
    }
    if (end < chunk.length) remainder = Buffer.from(chunk.subarray(end));
  }
  signal?.throwIfAborted();
  if (remainder.length > 0) yield Buffer.from(remainder.toString("base64"), "ascii");
}

export async function exportHouseholdTransferBackup(
  db: Database,
  mediaStore: ReceiptMediaStore,
  householdId: string,
  pendingState: HouseholdTransferPendingState,
  exportedAt = new Date(),
  pendingMedia: unknown = [],
): Promise<HouseholdBackupV7> {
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

function* jsonBytes(value: unknown, signal?: AbortSignal): Generator<Buffer> {
  signal?.throwIfAborted();
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw transferError("Transfer archive contains a value that cannot be serialized");
  signal?.throwIfAborted();

  for (let offset = 0; offset < serialized.length;) {
    signal?.throwIfAborted();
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

async function* tableBytes(
  table: HouseholdTransferTable,
  cursor: DatabaseCursor<{ data: HouseholdBackupRow }>,
  householdId: string,
  expectedCount: number,
  budget: HouseholdTransferJsonBudget,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  signal?.throwIfAborted();
  yield Buffer.from("[");
  let count = 0;
  for await (const { data } of cursor) {
    signal?.throwIfAborted();
    const row = table === "stocktake_observations"
      ? validateStocktakeObservationRow(data, count, { householdId })
      : table === "stocktake_photo_proposals" || table === "stocktake_found_items"
        ? reviewStreamRow(table, data, householdId)
        : projectHouseholdBackupV1Row(table, data);
    budget.accountValue(row, 3);
    if (count > 0) yield Buffer.from(",");
    yield* jsonBytes(row, signal);
    count += 1;
  }
  signal?.throwIfAborted();
  if (count !== expectedCount) throw transferError(`recordCounts.${table} does not match tables.${table}`);
  yield Buffer.from("]");
}

async function* pendingMediaObjectBytes(
  object: HouseholdBackupV5["pendingMedia"]["objects"][number],
  sourceArchive?: HouseholdTransferImportReader,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  signal?.throwIfAborted();
  const stagedPayload = object.bytesBase64;
  if (typeof stagedPayload !== "string" && !(stagedPayload instanceof StagedRetainedMediaPayload)) {
    throw transferError("Pending media payload is invalid");
  }
  const header = JSON.stringify({
    operationId: object.operationId,
    kind: object.kind,
    sha256: object.sha256,
    sizeBytes: object.sizeBytes,
  });
  yield Buffer.from(header.slice(0, -1) + ',\"bytesBase64\":\"', "utf8");
  if (typeof stagedPayload === "string") {
    for (let offset = 0; offset < stagedPayload.length; offset += HOUSEHOLD_TRANSFER_SERIALIZATION_CHUNK_BYTES) {
      signal?.throwIfAborted();
      yield Buffer.from(
        stagedPayload.slice(offset, offset + HOUSEHOLD_TRANSFER_SERIALIZATION_CHUNK_BYTES),
        "ascii",
      );
    }
  } else {
    if (!sourceArchive) {
      throw transferError("Staged pending media requires its source archive reader");
    }
    for await (const encoded of encodeBase64Chunks(
      streamStagedRetainedMedia(sourceArchive, stagedPayload, signal),
      signal,
    )) {
      yield encoded;
    }
  }
  signal?.throwIfAborted();
  yield Buffer.from('"}');
}

async function* pendingMediaArrayBytes(
  objects: readonly HouseholdBackupV5["pendingMedia"]["objects"][number][],
  budget: HouseholdTransferJsonBudget,
  sourceArchive?: HouseholdTransferImportReader,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  signal?.throwIfAborted();
  yield Buffer.from("[");
  for (const [index, object] of objects.entries()) {
    signal?.throwIfAborted();
    budget.accountValue({ ...object, bytesBase64: "" }, 3);
    if (index > 0) yield Buffer.from(",");
    yield* pendingMediaObjectBytes(object, sourceArchive, signal);
  }
  signal?.throwIfAborted();
  yield Buffer.from("]");
}

async function writeTransferChunk(
  output: PassThrough,
  chunk: Buffer,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (!output.write(chunk)) {
    try {
      await once(output, "drain", { signal });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  }
  signal.throwIfAborted();
}

// Keep the V7 wire format byte-for-byte compatible with JSON.stringify(backup),
// while retaining only the current media chunk and one encoded slice at a time.
export async function* streamHouseholdTransferBackup(
  db: Database,
  mediaStore: ReceiptMediaStore,
  householdId: string,
  pendingState: HouseholdTransferPendingState,
  exportedAt = new Date(),
  pendingMedia: unknown = [],
  pendingMediaArchive?: HouseholdTransferImportReader,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  signal?.throwIfAborted();
  const pendingObjects = decodeHouseholdTransferPendingMediaObjects(pendingMedia, pendingState);
  const header = {
    kind: HOUSEHOLD_BACKUP_KIND,
    formatVersion: HOUSEHOLD_TRANSFER_FORMAT_VERSION,
    exportedAt: exportedAt.toISOString(),
    householdId,
  };
  const budget = new HouseholdTransferJsonBudget();
  // The record counts are added after the relational snapshot opens. Account
  // the rest of the envelope now and account that property at its original depth.
  budget.accountValue({
    ...header,
    media: { content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT, objects: [] },
    pendingState,
    pendingMedia: { content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT, objects: [] },
    tables: Object.fromEntries(HOUSEHOLD_TRANSFER_TABLES.map((table) => [table, []])),
  });

  const mediaReferences = await readHouseholdTransferMediaReferences(db, householdId, budget, signal);
  // Lower bound only. Retained objects are already deduplicated, while pending
  // objects are encoded separately per operation. The stores enforce the exact
  // limit including relational rows as they stream.
  const prefix = Buffer.from(JSON.stringify(header).slice(0, -1));
  let minimumBytes = prefix.length;
  for (const objects of [mediaReferences, pendingObjects]) {
    for (const object of objects) minimumBytes += Math.ceil(object.sizeBytes / 3) * 4;
  }
  assertTransferSizeLimit(minimumBytes);
  yield prefix;
  yield Buffer.from(`,"media":{"content":${JSON.stringify(HOUSEHOLD_TRANSFER_MEDIA_CONTENT)},"objects":[`);
  let first = true;
  for await (const { reference, chunks } of streamTransferMedia(mediaReferences, mediaStore, signal)) {
    signal?.throwIfAborted();
    if (!first) yield Buffer.from(",");
    first = false;
    const { storageKey, sha256, sizeBytes } = reference;
    yield Buffer.from(JSON.stringify({ storageKey, sha256, sizeBytes }).slice(0, -1) + ',"bytesBase64":"');
    for await (const encoded of encodeBase64Chunks(chunks, signal)) yield encoded;
    signal?.throwIfAborted();
    yield Buffer.from('"}');
  }
  signal?.throwIfAborted();
  yield Buffer.from(']},"pendingState":');
  yield* jsonBytes(pendingState, signal);
  yield Buffer.from(`,"pendingMedia":{"content":${JSON.stringify(HOUSEHOLD_TRANSFER_MEDIA_CONTENT)},"objects":`);
  yield* pendingMediaArrayBytes(pendingObjects, budget, pendingMediaArchive, signal);
  yield Buffer.from('},"departedMemberIds":');

  const output = new PassThrough({
    readableHighWaterMark: 64 * 1024,
    writableHighWaterMark: 64 * 1024,
  });
  // The async iterator below observes stream failures. This listener also
  // prevents an early producer failure from becoming an unhandled event.
  output.on("error", () => undefined);

  const tableController = new AbortController();
  const forwardAbort = () => tableController.abort(signal?.reason);
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  const tableSignal = tableController.signal;

  let producerSettled = false;
  const producer = db.transaction(async (tx) => {
    tableSignal.throwIfAborted();
    await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const snapshot = await openHouseholdTransferStreamSnapshot(tx, householdId, mediaReferences, tableSignal);
    let streamFailed = false;
    let streamError: unknown;
    try {
      tableSignal.throwIfAborted();
      const departed = await readDepartures(tx, householdId, pendingState.memberId);
      budget.consumeNode();
      budget.accountBytes("departedMemberIds".length * 2);
      budget.accountValue(departed, 1);
      for (const chunk of jsonBytes(departed, tableSignal)) await writeTransferChunk(output, chunk, tableSignal);
      await writeTransferChunk(output, Buffer.from(',"recordCounts":'), tableSignal);
      budget.consumeNode();
      budget.accountBytes("recordCounts".length * 2);
      budget.accountValue(snapshot.recordCounts, 1);
      for (const chunk of jsonBytes(snapshot.recordCounts, tableSignal)) {
        await writeTransferChunk(output, chunk, tableSignal);
      }
      await writeTransferChunk(output, Buffer.from(',"tables":{'), tableSignal);
      for (const [index, table] of HOUSEHOLD_TRANSFER_TABLES.entries()) {
        tableSignal.throwIfAborted();
        if (index > 0) await writeTransferChunk(output, Buffer.from(","), tableSignal);
        await writeTransferChunk(output, Buffer.from(`${JSON.stringify(table)}:`), tableSignal);
        for await (const chunk of tableBytes(
          table,
          snapshot.tableCursors[table],
          householdId,
          snapshot.recordCounts[table],
          budget,
          tableSignal,
        )) {
          await writeTransferChunk(output, chunk, tableSignal);
        }
      }
      tableSignal.throwIfAborted();
      await writeTransferChunk(output, Buffer.from("}}"), tableSignal);
    } catch (error) {
      streamFailed = true;
      streamError = error;
      throw error;
    } finally {
      try {
        await snapshot.close();
      } catch (closeError) {
        if (streamFailed) {
          throw new AggregateError([streamError, closeError], "Household transfer stream and snapshot cleanup failed");
        }
        throw closeError;
      }
    }
  }).then(() => {
    tableSignal.throwIfAborted();
    output.end();
  }).catch((error: unknown) => {
    if (!output.destroyed) {
      output.destroy(error instanceof Error ? error : new Error("Household transfer stream failed", { cause: error }));
    }
    throw error;
  }).finally(() => {
    producerSettled = true;
  });
  void producer.catch(() => undefined);

  try {
    for await (const chunk of output) {
      signal?.throwIfAborted();
      yield chunk;
    }
    signal?.throwIfAborted();
    await producer;
  } finally {
    if (!producerSettled) tableController.abort(new Error("Household transfer stream consumer stopped"));
    output.destroy();
    let producerFailed = false;
    let producerError: unknown;
    try {
      await producer;
    } catch (error) {
      producerFailed = true;
      producerError = error;
    }
    signal?.removeEventListener("abort", forwardAbort);
    if (producerFailed && (!tableSignal.aborted || producerError !== tableSignal.reason)) {
      throw producerError;
    }
  }
}

export function decodeHouseholdTransferBackup(input: unknown, expectedHouseholdId?: string): HouseholdTransferBackup {
  const root = asObject(input, "backup");
  if (root.kind !== HOUSEHOLD_BACKUP_KIND) throw transferError("kind is unsupported");
  if (
    root.formatVersion !== HOUSEHOLD_TRANSFER_V2_FORMAT_VERSION
    && root.formatVersion !== HOUSEHOLD_TRANSFER_V3_FORMAT_VERSION
    && root.formatVersion !== HOUSEHOLD_TRANSFER_V4_FORMAT_VERSION
    && root.formatVersion !== HOUSEHOLD_TRANSFER_V5_FORMAT_VERSION
    && root.formatVersion !== HOUSEHOLD_TRANSFER_V6_FORMAT_VERSION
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

  const expected = root.formatVersion >= HOUSEHOLD_TRANSFER_V6_FORMAT_VERSION ? HOUSEHOLD_TRANSFER_TABLES : LEGACY_TRANSFER_TABLES;
  assertExactKeys(tables, expected, "tables");
  assertExactKeys(recordCounts, expected, "recordCounts");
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
    } as Record<LegacyTransferTable, number>,
    tables: {
      ...logical.tables,
      stocktake_observations: stocktakeObservations,
    } as Record<LegacyTransferTable, HouseholdBackupRow[]>,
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
  const base: HouseholdBackupV5 = {
    ...common,
    formatVersion: HOUSEHOLD_TRANSFER_V5_FORMAT_VERSION,
    pendingState,
    pendingMedia: {
      content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT,
      objects: decodeHouseholdTransferPendingMediaObjects(pendingMedia.objects, pendingState),
    },
  };
  if (root.formatVersion === HOUSEHOLD_TRANSFER_V5_FORMAT_VERSION) {
    validateHouseholdTransferMedia(base);
    return base;
  }
  const review = validateStocktakeReview(logical.householdId, tables, recordCounts);
  const backup: HouseholdBackupV6 = {
    ...base,
    formatVersion: HOUSEHOLD_TRANSFER_V6_FORMAT_VERSION,
    tables: { ...base.tables, ...review },
    recordCounts: {
      ...base.recordCounts,
      stocktake_photo_proposals: review.stocktake_photo_proposals.length,
      stocktake_found_items: review.stocktake_found_items.length,
    },
  };
  validateHouseholdTransferMedia(backup);
  if (root.formatVersion === HOUSEHOLD_TRANSFER_FORMAT_VERSION) {
    return {
      ...backup,
      formatVersion: HOUSEHOLD_TRANSFER_FORMAT_VERSION,
      departedMemberIds: validateDepartures(root.departedMemberIds, logical.tables.household_memberships, pendingState.memberId),
    };
  }
  return backup;
}

export function householdTransferPendingState(
  backup: HouseholdTransferBackup,
  expectedMemberId?: string,
): HouseholdTransferPendingState | null {
  if (!("pendingState" in backup)) return null;
  if (expectedMemberId && backup.pendingState.memberId !== expectedMemberId) {
    throw transferError("pendingState belongs to another member");
  }
  return backup.pendingState;
}

export function householdTransferPendingMedia(
  backup: HouseholdTransferBackup,
  expectedMemberId?: string,
): HouseholdTransferPendingMediaObject[] {
  if (!("pendingMedia" in backup)) return [];
  if (expectedMemberId && backup.pendingState.memberId !== expectedMemberId) {
    throw transferError("pendingMedia belongs to another member");
  }
  return backup.pendingMedia.objects;
}

export function householdTransferPendingMediaDescriptors(
  backup: HouseholdTransferBackup,
  expectedMemberId?: string,
): HouseholdTransferPendingMediaDescriptor[] {
  return householdTransferPendingMedia(backup, expectedMemberId).map((object) => {
    const payload = object.bytesBase64;
    if (!(payload instanceof StagedRetainedMediaPayload)) {
      throw transferError(`pendingMedia.objects for ${object.operationId} is not staged for streaming`);
    }
    const start = payload.start + 1;
    const end = payload.end - 1;
    const encodedSize = Math.ceil(object.sizeBytes / 3) * 4;
    if (
      payload.sizeBytes !== object.sizeBytes || payload.sha256 !== object.sha256 ||
      end - start !== encodedSize
    ) {
      throw transferError(`pendingMedia.objects for ${object.operationId} is not a canonical raw base64 range`);
    }
    return {
      operationId: object.operationId,
      kind: object.kind,
      sha256: object.sha256,
      sizeBytes: object.sizeBytes,
      archiveRange: {
        start,
        end,
      },
    };
  });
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
