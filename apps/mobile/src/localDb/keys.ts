import type { AccessContext } from "../household/accessContext";

function scopedKey(kind: string, { householdId, memberId }: AccessContext): string {
  // Retain unambiguous pre-v9 keys. A JSON tuple cannot overlap the old prefix.
  return householdId.includes(":") || memberId.includes(":")
    ? JSON.stringify([kind, householdId, memberId])
    : `${kind}:${householdId}:${memberId}`;
}

export function activeReceiptSessionKey(access: AccessContext): string {
  return scopedKey("active_receipt_session", access);
}

export function householdTransferImportAttemptKey(access: AccessContext): string {
  return scopedKey("household_transfer_import_attempt", access);
}

export function householdTransferExportAttemptKey(access: AccessContext): string {
  return scopedKey("household_transfer_export_attempt", access);
}

export function householdSyncRevisionKey(access: AccessContext): string {
  return scopedKey("household_sync_revision", access);
}

export function householdSnapshotRevisionKey(access: AccessContext): string {
  return scopedKey("household_snapshot_revision", access);
}
