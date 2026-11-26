import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Database } from "../db/client.js";
import type { ReceiptMediaStore } from "../receipts/receiptMediaStore.js";
import {
  decodeHouseholdBackup,
  exportHouseholdBackup,
  HOUSEHOLD_BACKUP_KIND,
  HOUSEHOLD_BACKUP_TABLES,
  type HouseholdBackupRow,
  type HouseholdBackupTable,
  type HouseholdBackupV1,
} from "./householdBackup.js";

export const HOUSEHOLD_TRANSFER_FORMAT_VERSION = 2;
export const HOUSEHOLD_TRANSFER_MEDIA_CONTENT = "embedded_base64";

export interface HouseholdTransferMediaObject {
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  bytesBase64: string;
}

export interface HouseholdBackupV2 {
  kind: typeof HOUSEHOLD_BACKUP_KIND;
  formatVersion: typeof HOUSEHOLD_TRANSFER_FORMAT_VERSION;
  exportedAt: string;
  householdId: string;
  media: {
    content: typeof HOUSEHOLD_TRANSFER_MEDIA_CONTENT;
    objects: HouseholdTransferMediaObject[];
  };
  recordCounts: Record<HouseholdBackupTable, number>;
  tables: Record<HouseholdBackupTable, HouseholdBackupRow[]>;
}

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
  const descriptorOnly = row.kind === "fixture" || row.kind === "fixture-reference";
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

function mediaReferences(backup: Pick<HouseholdBackupV1, "tables">): MediaReference[] {
  const references = [
    ...backup.tables.receipt_sources.map(receiptSourceMediaReference),
    ...backup.tables.receipt_recovery_photos.map(recoveryPhotoMediaReference),
  ].filter((reference): reference is MediaReference => reference !== null);
  const byStorageKey = new Map<string, MediaReference>();
  for (const reference of references) {
    if (!/^[a-f0-9]{64}$/.test(reference.sha256)) {
      throw transferError(`${reference.label}.sha256 must be a lowercase SHA-256 digest`);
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

function decodeBase64(value: unknown, label: string): Buffer {
  if (typeof value !== "string" || !value) throw transferError(`${label}.bytesBase64 must be a non-empty string`);
  const buffer = Buffer.from(value, "base64");
  if (buffer.toString("base64") !== value) throw transferError(`${label}.bytesBase64 is not canonical base64`);
  return buffer;
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw transferError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

export function householdTransferLogicalBackup(backup: HouseholdBackupV2): HouseholdBackupV1 {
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

export function householdTransferMediaBytes(backup: HouseholdBackupV2): HouseholdTransferMediaBytes[] {
  const references = mediaReferences(householdTransferLogicalBackup(backup));
  const referenceByStorageKey = new Map(references.map((reference) => [reference.storageKey, reference]));
  const seen = new Set<string>();
  const decoded = backup.media.objects.map((object, index) => {
    const label = `media.objects[${index}]`;
    if (seen.has(object.storageKey)) throw transferError(`${label}.storageKey is duplicated`);
    seen.add(object.storageKey);
    const reference = referenceByStorageKey.get(object.storageKey);
    if (!reference) throw transferError(`${label}.storageKey is not referenced by this household`);
    if (object.sha256 !== reference.sha256) throw transferError(`${label}.sha256 does not match its household reference`);
    if (object.sizeBytes !== reference.sizeBytes) throw transferError(`${label}.sizeBytes does not match its household reference`);
    const buffer = decodeBase64(object.bytesBase64, label);
    if (buffer.length !== object.sizeBytes) throw transferError(`${label}.sizeBytes does not match embedded bytes`);
    if (sha256(buffer) !== object.sha256) throw transferError(`${label}.sha256 does not match embedded bytes`);
    return { storageKey: object.storageKey, sha256: object.sha256, sizeBytes: object.sizeBytes, buffer };
  });
  if (seen.size !== references.length) throw transferError("media objects do not cover every retained household source");
  return decoded.sort((left, right) => left.storageKey.localeCompare(right.storageKey));
}

export async function exportHouseholdTransferBackup(
  db: Database,
  mediaStore: ReceiptMediaStore,
  householdId: string,
  exportedAt = new Date(),
): Promise<HouseholdBackupV2> {
  const logical = await exportHouseholdBackup(db, householdId, exportedAt);
  const objects: HouseholdTransferMediaObject[] = [];
  for (const reference of mediaReferences(logical)) {
    const path = await mediaStore.resolvePath(reference.storageKey, reference.sha256);
    const buffer = await readFile(path);
    if (buffer.length !== reference.sizeBytes) throw transferError(`${reference.label} size does not match retained media`);
    objects.push({
      storageKey: reference.storageKey,
      sha256: reference.sha256,
      sizeBytes: reference.sizeBytes,
      bytesBase64: buffer.toString("base64"),
    });
  }
  return {
    kind: logical.kind,
    formatVersion: HOUSEHOLD_TRANSFER_FORMAT_VERSION,
    exportedAt: logical.exportedAt,
    householdId: logical.householdId,
    media: { content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT, objects },
    recordCounts: logical.recordCounts,
    tables: logical.tables,
  };
}

export function decodeHouseholdTransferBackup(input: unknown, expectedHouseholdId?: string): HouseholdBackupV2 {
  const root = asObject(input, "backup");
  if (root.kind !== HOUSEHOLD_BACKUP_KIND) throw transferError("kind is unsupported");
  if (root.formatVersion !== HOUSEHOLD_TRANSFER_FORMAT_VERSION) throw transferError("formatVersion is unsupported");
  const media = asObject(root.media, "media");
  if (media.content !== HOUSEHOLD_TRANSFER_MEDIA_CONTENT) throw transferError("media content mode is unsupported");
  if (!Array.isArray(media.objects)) throw transferError("media.objects must be an array");

  const logical = decodeHouseholdBackup(
    {
      ...root,
      formatVersion: 1,
      media: { content: "descriptors_only" },
    },
    expectedHouseholdId,
  );
  const backup: HouseholdBackupV2 = {
    kind: logical.kind,
    formatVersion: HOUSEHOLD_TRANSFER_FORMAT_VERSION,
    exportedAt: logical.exportedAt,
    householdId: logical.householdId,
    media: {
      content: HOUSEHOLD_TRANSFER_MEDIA_CONTENT,
      objects: media.objects.map((value, index) => {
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
      }),
    },
    recordCounts: logical.recordCounts,
    tables: logical.tables,
  };
  householdTransferMediaBytes(backup);
  return backup;
}

export function householdTransferBackupSummary(backup: HouseholdBackupV2) {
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
    totalRecords: HOUSEHOLD_BACKUP_TABLES.reduce((total, table) => total + backup.recordCounts[table], 0),
  };
}
