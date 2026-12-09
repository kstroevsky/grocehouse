import type { SQLiteDatabase } from "expo-sqlite";
import type { AccessContext } from "../household/accessContext";
import { householdTransferExportAttemptKey, householdTransferImportAttemptKey } from "./keys";

export interface HouseholdTransferImportAttemptRecord {
  fileUri: string;
  sizeBytes: number;
  sha256: string;
  sessionId: string | null;
}

interface StoredHouseholdTransferImportAttempt extends HouseholdTransferImportAttemptRecord {
  version: 1;
}

type HouseholdTransferAttemptConnection = Pick<SQLiteDatabase, "getFirstAsync" | "runAsync">;

function parseAttempt(value: string): HouseholdTransferImportAttemptRecord | null {
  try {
    const parsed = JSON.parse(value) as Partial<StoredHouseholdTransferImportAttempt> | null;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return null;
    if (typeof parsed.fileUri !== "string" || parsed.fileUri.length === 0) return null;
    const sizeBytes = parsed.sizeBytes;
    if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) return null;
    if (typeof parsed.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(parsed.sha256)) return null;
    if (parsed.sessionId !== null && (typeof parsed.sessionId !== "string" || parsed.sessionId.length === 0)) return null;
    return {
      fileUri: parsed.fileUri,
      sizeBytes,
      sha256: parsed.sha256,
      sessionId: parsed.sessionId,
    };
  } catch {
    return null;
  }
}

export async function readHouseholdTransferImportAttempt(
  db: HouseholdTransferAttemptConnection,
  access: AccessContext,
): Promise<HouseholdTransferImportAttemptRecord | null> {
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM local_meta WHERE key=?`,
    householdTransferImportAttemptKey(access),
  );
  return row ? parseAttempt(row.value) : null;
}

export async function saveHouseholdTransferImportAttempt(
  db: HouseholdTransferAttemptConnection,
  access: AccessContext,
  attempt: HouseholdTransferImportAttemptRecord,
): Promise<void> {
  const stored: StoredHouseholdTransferImportAttempt = { version: 1, ...attempt };
  await db.runAsync(
    `INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`,
    householdTransferImportAttemptKey(access),
    JSON.stringify(stored),
  );
}

export async function clearHouseholdTransferImportAttempt(
  db: HouseholdTransferAttemptConnection,
  access: AccessContext,
): Promise<void> {
  await db.runAsync(
    `DELETE FROM local_meta WHERE key=?`,
    householdTransferImportAttemptKey(access),
  );
}

export async function readHouseholdTransferExportAttempt(
  db: HouseholdTransferAttemptConnection,
  access: AccessContext,
): Promise<HouseholdTransferImportAttemptRecord | null> {
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM local_meta WHERE key=?`,
    householdTransferExportAttemptKey(access),
  );
  return row ? parseAttempt(row.value) : null;
}

export async function saveHouseholdTransferExportAttempt(
  db: HouseholdTransferAttemptConnection,
  access: AccessContext,
  attempt: HouseholdTransferImportAttemptRecord | null,
): Promise<void> {
  const key = householdTransferExportAttemptKey(access);
  if (!attempt) {
    await db.runAsync(`DELETE FROM local_meta WHERE key=?`, key);
    return;
  }
  const stored: StoredHouseholdTransferImportAttempt = { version: 1, ...attempt };
  await db.runAsync(`INSERT OR REPLACE INTO local_meta(key,value) VALUES(?,?)`, key, JSON.stringify(stored));
}
