import {
  androidReceiptObservationSubmissionSchema,
  canonicalNormalizedReceiptOcrJson,
  normalizeNativeReceiptOcr,
  type AndroidReceiptObservationSubmission,
} from '@groceries/contracts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { ReceiptIntakeStatus } from '../../api';
import type { NativeReceiptOcrElement, NativeReceiptOcrResult } from '../../../modules/receipt-ocr/src/ReceiptOcr.types';

// Both replay and recovery fingerprint the parsed submission in schema order.
export function nativeReceiptFingerprint(submission: AndroidReceiptObservationSubmission): string {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(submission))));
}

export function matchesNativeIntake(submission: AndroidReceiptObservationSubmission, intake: ReceiptIntakeStatus): boolean {
  const source = intake.source;
  return intake.intakeId === submission.intakeId
    && source?.sha256 === submission.imageSha256
    && source.sizeBytes === submission.imageSizeBytes
    && (source.contentType === undefined || source.contentType === submission.imageContentType)
    && intake.nativeFingerprint === nativeReceiptFingerprint(submission);
}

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
  const { imageWidth, imageHeight } = args.native;
  // ML Kit can return empty rectangles on small images or project boxes
  // outside the frame. Preserve the text without inventing pixel locations.
  function token({ id, text, bounds, corners, confidence }: NativeReceiptOcrElement) {
    const unavailable = bounds && (bounds.left === bounds.right || bounds.top === bounds.bottom
      || bounds.left < 0 || bounds.top < 0
      || bounds.right > imageWidth || bounds.bottom > imageHeight);
    const outside = corners?.some(({ x, y }) => x < 0 || y < 0 || x > imageWidth || y > imageHeight);
    return { id, text, bounds: unavailable ? null : bounds, corners: outside ? null : corners, confidence };
  }
  const lines = args.native.lines.map((line) => ({ ...token(line), elements: line.elements.map(token) }));
  const normalized = normalizeNativeReceiptOcr({ ...args.native, lines });
  const observationSha256 = bytesToHex(sha256(new TextEncoder().encode(canonicalNormalizedReceiptOcrJson(normalized.result))));
  const raw = {
    version: 20,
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
    lines,
    issues: normalized.issues,
  };
  const metadataBytes = new TextEncoder().encode(JSON.stringify(raw));
  if (metadataBytes.byteLength > 256 * 1024) {
    throw new Error('Native receipt evidence exceeds the upload limit and requires manual recovery');
  }
  return androidReceiptObservationSubmissionSchema.parse(raw);
}
