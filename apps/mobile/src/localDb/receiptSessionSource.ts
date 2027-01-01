// A fresh session awaiting a replacement owns no files from the missing server review.
export const MISSING_RECEIPT_SOURCE_URI = "receipt:missing";

// Manual evidence is stored in the durable outbox and server draft, never in an image file.
export const MANUAL_RECEIPT_SOURCE_URI = "manual:purchase";
export const MANUAL_RECEIPT_SOURCE_NAME = "Manual purchase";

export function isManualReceiptSource(uri: string): boolean {
  return uri === MANUAL_RECEIPT_SOURCE_URI;
}

export function manualReceiptOperationId(sessionId: string): string {
  return `receipt-manual:${sessionId}`;
}

export function manualReceiptRecoveryOperationId(sessionId: string): string {
  return `receipt-manual-recovery:${sessionId}`;
}
