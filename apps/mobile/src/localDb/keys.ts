import type { AccessContext } from "../household/accessContext";

export function activeReceiptSessionKey(access: AccessContext): string {
  return `active_receipt_session:${access.householdId}:${access.memberId}`;
}

export function householdTransferImportAttemptKey(access: AccessContext): string {
  return `household_transfer_import_attempt:${access.householdId}:${access.memberId}`;
}

export function householdTransferExportAttemptKey(access: AccessContext): string {
  return `household_transfer_export_attempt:${access.householdId}:${access.memberId}`;
}

export function householdSyncRevisionKey(access: AccessContext): string {
  return `household_sync_revision:${access.householdId}:${access.memberId}`;
}

export function householdSnapshotRevisionKey(access: AccessContext): string {
  return `household_snapshot_revision:${access.householdId}:${access.memberId}`;
}
