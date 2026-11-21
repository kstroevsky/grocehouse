import type { AccessContext } from "../accessContext";

export function activeReceiptSessionKey(access: AccessContext): string {
  return `active_receipt_session:${access.householdId}:${access.memberId}`;
}
