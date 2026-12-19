import {
  androidReceiptObservationSubmissionSchema,
  canonicalNormalizedReceiptOcrJson,
  normalizeNativeReceiptOcr,
  type AndroidReceiptObservationSubmission,
} from '@groceries/contracts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { NativeReceiptOcrResult } from '../../../modules/receipt-ocr/src/ReceiptOcr.types';

/** The user supplies a calendar day. Noon UTC preserves the chosen day across
 * German DST transitions. It is an explicit date-only convention, never an
 * inferred receipt time, and the basis remains in the submitted evidence. */
export function verifiedPurchaseDay(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Enter a purchase day in YYYY-MM-DD format');
  const date = new Date(`${day}T12:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new Error('Enter a valid calendar purchase day');
  }
  return date.toISOString();
}

export function createNativeReceiptSubmission(args: {
  intakeId: string;
  purchaseDay: string;
  sourceContentType: "image/png" | "image/jpeg";
  sourceSha256: string;
  sourceSizeBytes: number;
  native: NativeReceiptOcrResult;
}): AndroidReceiptObservationSubmission {
  const normalized = normalizeNativeReceiptOcr(args.native);
  const observationSha256 = bytesToHex(sha256(new TextEncoder().encode(canonicalNormalizedReceiptOcrJson(normalized.result))));
  const raw = {
    version: 1,
    intakeId: args.intakeId,
    attemptId: `native:${args.intakeId}`,
    engine: args.native.engine,
    engineVersion: '16.0.1',
    imageContentType: args.sourceContentType,
    imageSha256: args.sourceSha256,
    imageSizeBytes: args.sourceSizeBytes,
    imageWidth: args.native.imageWidth,
    imageHeight: args.native.imageHeight,
    rotationDegrees: args.native.rotationDegrees,
    capture: { origin: 'unknown' },
    purchasedAt: verifiedPurchaseDay(args.purchaseDay),
    purchaseDateProvenance: 'user-entered-day',
    normalized: normalized.result,
    observationSha256,
    lines: args.native.lines.map((line) => ({
      id: line.id,
      text: line.text,
      bounds: line.bounds,
      corners: line.corners,
      confidence: line.confidence,
      elements: line.elements.map((element) => ({
        id: element.id,
        text: element.text,
        bounds: element.bounds,
        corners: element.corners,
        confidence: element.confidence,
      })),
    })),
    issues: normalized.issues,
  };
  const metadataBytes = new TextEncoder().encode(JSON.stringify(raw));
  if (metadataBytes.byteLength > 256 * 1024) {
    throw new Error('Native receipt evidence exceeds the upload limit and requires manual recovery');
  }
  return androidReceiptObservationSubmissionSchema.parse(raw);
}
