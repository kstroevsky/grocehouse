import { z } from "zod";
import type {
  NormalizedReceiptOcrObservation,
  NormalizedReceiptOcrResult,
} from "@groceries/domain";

export const normalizedReceiptOcrObservationSchema = z.object({
  text: z.string().min(1).max(1_000),
  alternatives: z.array(z.string().min(1).max(1_000)).max(8).optional(),
  confidence: z.number().min(0).max(1).optional(),
  totalRecovery: z.boolean().optional(),
  page: z.number().int().min(0).max(100).optional(),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0).max(1),
  height: z.number().min(0).max(1),
}).strict().superRefine((observation, context) => {
  if (observation.x + observation.width > 1.000001) {
    context.addIssue({ code: "custom", path: ["width"], message: "Observation must fit inside the normalized page" });
  }
  if (observation.y + observation.height > 1.000001) {
    context.addIssue({ code: "custom", path: ["height"], message: "Observation must fit inside the normalized page" });
  }
}) satisfies z.ZodType<NormalizedReceiptOcrObservation>;

export const normalizedReceiptOcrResultSchema = z.object({
  provider: z.string().trim().min(1).max(80),
  coordinateSystem: z.literal("normalized-bottom-left"),
  capturedAt: z.string().max(64).optional(),
  observations: z.array(normalizedReceiptOcrObservationSchema).min(1).max(500),
}).strict() satisfies z.ZodType<NormalizedReceiptOcrResult>;

export type NormalizedReceiptOcrObservationPayload = z.infer<typeof normalizedReceiptOcrObservationSchema>;
export type NormalizedReceiptOcrResultPayload = z.infer<typeof normalizedReceiptOcrResultSchema>;

/** Canonical JSON for normalized Android observations, in Zod schema key order. */
export function canonicalNormalizedReceiptOcrJson(value: NormalizedReceiptOcrResultPayload): string {
  return JSON.stringify(normalizedReceiptOcrResultSchema.parse(value));
}

// UTF-8 JSON metadata is capped at 256 KiB by the upload route. The order of
// these fields is also the canonical order used for semantic replay hashing.
const nativeBoxSchema = z.object({
  left: z.number().int().min(0),
  top: z.number().int().min(0),
  right: z.number().int().positive(),
  bottom: z.number().int().positive(),
}).strict().refine((box) => box.right > box.left && box.bottom > box.top);

const nativeTokenSchema = z.object({
  id: z.string().min(1).max(100),
  text: z.string().min(1).max(1_000),
  bounds: nativeBoxSchema.nullable(),
  corners: z.array(z.object({
    x: z.number().int().min(0),
    y: z.number().int().min(0),
  }).strict()).max(4).nullable().optional(),
  confidence: z.number().min(0).max(1).nullable(),
}).strict();

export const androidReceiptObservationSubmissionSchema = z.object({
  version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7), z.literal(8), z.literal(9), z.literal(10), z.literal(11), z.literal(12), z.literal(13), z.literal(14), z.literal(15), z.literal(16), z.literal(17), z.literal(18), z.literal(19), z.literal(20)]),
  intakeId: z.string().trim().min(8).max(200),
  attemptId: z.string().min(8).max(200),
  engine: z.literal("mlkit-latin-bundled"),
  engineVersion: z.literal("16.0.1"),
  imageContentType: z.enum(["image/png", "image/jpeg"]),
  imageSha256: z.string().regex(/^[a-f0-9]{64}$/),
  imageSizeBytes: z.number().int().positive().max(25 * 1024 * 1024),
  imageWidth: z.number().int().positive().max(12000),
  imageHeight: z.number().int().positive().max(12000),
  rotationDegrees: z.literal(0),
  capture: z.object({
    capturedAt: z.string().datetime().optional(),
    origin: z.enum(["camera", "gallery", "unknown"]),
  }).strict(),
  // An explicitly confirmed date is required before authoritative draft creation.
  purchasedAt: z.string().datetime(),
  purchaseDateProvenance: z.literal("user-entered-day"),
  normalized: normalizedReceiptOcrResultSchema.extend({
    provider: z.literal("android-mlkit-latin"),
    capturedAt: z.never().optional(),
  }),
  observationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  lines: z.array(nativeTokenSchema.extend({
    elements: z.array(nativeTokenSchema).max(100),
  })).min(1).max(500),
  issues: z.array(z.object({
    lineId: z.string().min(1).max(100),
    reason: z.enum(["missing-bounds", "ambiguous-amount"]),
  }).strict()).max(500),
}).strict().superRefine((value, context) => {
  if (value.imageWidth * value.imageHeight > 12_000_000) {
    context.addIssue({ code: "custom", path: ["imageWidth"], message: "Image exceeds OCR pixel budget" });
  }
  if (new TextEncoder().encode(JSON.stringify(value)).length > 256 * 1024) {
    context.addIssue({ code: "custom", message: "Native receipt metadata exceeds size limit" });
    return;
  }
  try {
    const derived = normalizeNativeReceiptOcr({ ...value, coordinateSystem: "mlkit-image-pixels" }, value.version === 1 ? 1 : 2);
    if (JSON.stringify(derived.result) !== JSON.stringify(value.normalized)
      || JSON.stringify(derived.issues) !== JSON.stringify(value.issues)) {
      context.addIssue({ code: "custom", message: "Native observations disagree with source lines" });
    }
  } catch {
    context.addIssue({ code: "custom", message: "Invalid native receipt observations" });
  }
  const lineIds = new Set<string>();
  const tokenIds = new Set<string>();
  for (const [index, line] of value.lines.entries()) {
    if (lineIds.has(line.id)) context.addIssue({ code: "custom", path: ["lines", index, "id"], message: "Duplicate line ID" });
    lineIds.add(line.id);
    for (const [tokenIndex, token] of [line, ...line.elements].entries()) {
      if (tokenIds.has(token.id)) context.addIssue({ code: "custom", path: ["lines", index, "elements", tokenIndex, "id"], message: "Duplicate token ID" });
      tokenIds.add(token.id);
      const box = token.bounds;
      if (box && (box.right > value.imageWidth || box.bottom > value.imageHeight)) {
        context.addIssue({ code: "custom", path: ["lines", index, "bounds"], message: "Token bounds exceed image" });
      }
      if (token.corners?.some((point) => point.x > value.imageWidth || point.y > value.imageHeight)) {
        context.addIssue({ code: "custom", path: ["lines", index, "corners"], message: "Token corners exceed image" });
      }
    }
  }
  for (const [index, issue] of value.issues.entries()) {
    if (!lineIds.has(issue.lineId)) context.addIssue({ code: "custom", path: ["issues", index, "lineId"], message: "Unknown source line" });
  }
});

export type AndroidReceiptObservationSubmission = z.infer<typeof androidReceiptObservationSubmissionSchema>;


export const nativeReceiptCommandSchema = z.object({
  sessionId: z.string().min(8).max(200),
  originalName: z.string().min(1),
  uri: z.string().min(1),
  nativeSubmission: androidReceiptObservationSubmissionSchema,
}).strict().refine((value) => value.sessionId === value.nativeSubmission.intakeId);

type NativeReceiptOcrBounds = z.infer<typeof nativeBoxSchema>;
type NativeReceiptOcrElement = z.infer<typeof nativeTokenSchema>;
export interface NativeReceiptOcrResult {
  imageWidth: number;
  imageHeight: number;
  rotationDegrees: number;
  coordinateSystem: "mlkit-image-pixels";
  lines: Array<NativeReceiptOcrElement & { elements: NativeReceiptOcrElement[] }>;
}

export interface NativeReceiptOcrNormalization {
  result: NormalizedReceiptOcrResult;
  // Missing geometry and ambiguous price associations must remain visible to review.
  issues: Array<{ lineId: string; reason: 'missing-bounds' | 'ambiguous-amount' }>;
}

const amount = /^[-+]?\d{1,5}[,.]\d{2}(?:\s*[AB])?$/i;
const anyAmount = /\d+[,.]\d{2}/;

function normalizedBox(
  bounds: NativeReceiptOcrBounds | null,
  imageWidth: number,
  imageHeight: number,
): Pick<NormalizedReceiptOcrObservation, 'x' | 'y' | 'width' | 'height'> | null {
  if (!bounds) return null;
  const { left, top, right, bottom } = bounds;
  if (![left, top, right, bottom].every(Number.isFinite)
    || left < 0 || top < 0 || right > imageWidth || bottom > imageHeight
    || right <= left || bottom <= top) return null;
  return {
    x: left / imageWidth,
    y: (imageHeight - bottom) / imageHeight,
    width: (right - left) / imageWidth,
    height: (bottom - top) / imageHeight,
  };
}

function unionBoxes(elements: NativeReceiptOcrElement[]): NativeReceiptOcrBounds | null {
  if (elements.length === 0 || elements.some((element) => !element.bounds)) return null;
  const boxes = elements.map((element) => element.bounds!);
  return {
    left: Math.min(...boxes.map((box) => box.left)),
    top: Math.min(...boxes.map((box) => box.top)),
    right: Math.max(...boxes.map((box) => box.right)),
    bottom: Math.max(...boxes.map((box) => box.bottom)),
  };
}

function confidence(values: Array<number | null>): number | undefined {
  const known = values.filter((value): value is number => value !== null && Number.isFinite(value) && value >= 0 && value <= 1);
  return known.length ? Math.min(...known) : undefined;
}

/**
 * Convert one hierarchy of ML Kit lines into the shared receipt parser's coordinates.
 * InputImage.fromFilePath already applies JPEG EXIF orientation. The current native
 * implementation reports upright pixels and rotation 0. Reject a different coordinate
 * system until its inverse transform is explicitly defined and device-verified.
 *
 * Each native line contributes one observation, except an unambiguous separately
 * boxed trailing amount. Elements are never emitted again as independent rows.
 */
export function normalizeNativeReceiptOcr(
  native: NativeReceiptOcrResult,
  version: 1 | 2 = 2,
): NativeReceiptOcrNormalization {
  const { imageWidth, imageHeight } = native;
  if (native.coordinateSystem !== 'mlkit-image-pixels' || native.rotationDegrees !== 0
    || !Number.isSafeInteger(imageWidth) || !Number.isSafeInteger(imageHeight)
    || imageWidth <= 0 || imageHeight <= 0 || imageWidth * imageHeight > 12_000_000) {
    throw new Error('Unsupported native OCR image geometry');
  }

  const observations: NormalizedReceiptOcrObservation[] = [];
  const issues: NativeReceiptOcrNormalization['issues'] = [];

  for (const line of native.lines) {
    if (!line.text.trim()) continue;
    const elements = line.elements;
    const matchesParent = line.text.trim() === elements.map((element) => element.text.trim()).join(" ");
    // Keep the entire line in raw evidence. A complete German savings notice
    // describes an existing discount and must never consume a product price.
    if (version === 2 && matchesParent && /^Sie\s+sparen\s+\d{1,3}%\s+oder\s+\d{1,5}[,.]\d{2}\s+EUR!$/i
      .test(line.text.normalize("NFD").replace(/\p{M}/gu, "").trim())) continue;

    // A standalone price followed by a tax letter is one charge. The
    // reverse order can be a tax summary, not an item named "A" or "B".
    const taggedPrice = version === 2 && matchesParent
      && /^[-+]?\d{1,5}[,.] ?\d{2} [AB]$/i.test(line.text.trim())
      && /^[AB]$/i.test(elements.at(-1)?.text.trim() ?? "");
    const taxSummary = version === 2 && /^[AB]\s+\d+[,.]\d{2}%?$/i.test(line.text.trim());
    const priceElements = elements.filter((element) => amount.test(element.text.trim()));
    const lastElement = elements.at(-1);
    const inconsistentPrice = version === 2 && !matchesParent && priceElements.length > 0;
    const canSplit = !inconsistentPrice && !taxSummary && elements.length >= 2 && lastElement != null
      && amount.test(lastElement.text.trim()) && priceElements.length === 1
      && elements.slice(0, -1).some((element) => /[\p{L}]/u.test(element.text));

    const parentConfidence = version === 2 ? line.confidence : null;
    const parts = canSplit
      ? [
        { text: elements.slice(0, -1).map((element) => element.text).join(' ').trim(), bounds: unionBoxes(elements.slice(0, -1)), confidence: confidence([parentConfidence, ...elements.slice(0, -1).map((element) => element.confidence)]) },
        { text: lastElement.text.trim(), bounds: lastElement.bounds, confidence: confidence([parentConfidence, lastElement.confidence]) },
      ]
      : [{
        text: line.text.trim(),
        bounds: line.bounds ?? unionBoxes(elements),
        confidence: confidence(taggedPrice
          ? [line.confidence, ...elements.slice(0, -1).map((element) => element.confidence)]
          : [line.confidence]),
      }];

    const converted: NormalizedReceiptOcrObservation[] = [];
    let missingBounds = false;
    for (const part of parts) {
      const box = normalizedBox(part.bounds, imageWidth, imageHeight);
      if (!box) {
        missingBounds = true;
        continue;
      }
      converted.push({ text: part.text, page: 0, ...box, ...(part.confidence === undefined ? {} : { confidence: part.confidence }) });
    }
    if (missingBounds) issues.push({ lineId: line.id, reason: 'missing-bounds' });
    // Both halves of a split belong to one purchase row. Retain neither if
    // either half has lost its position, to avoid attaching a price elsewhere.
    if (!missingBounds) observations.push(...converted);
    const mixedAmount = elements.length >= 2 && /[\p{L}]/u.test(line.text)
      && (anyAmount.test(line.text) || (version === 2 && /\d+[,.]\s+\d{2}/.test(line.text)));
    if (!taggedPrice && !canSplit && (taxSummary || inconsistentPrice || mixedAmount)) {
      issues.push({ lineId: line.id, reason: 'ambiguous-amount' });
    }
  }

  // Fail closed on empty or excessive evidence. Never silently truncate OCR rows.
  const result = normalizedReceiptOcrResultSchema.parse({
    provider: 'android-mlkit-latin',
    coordinateSystem: 'normalized-bottom-left',
    observations,
  });
  return { result, issues };
}

// A paired private processing file carries the expected digest across restarts.
// The server uses this marker only to validate archive contents, never to read a URI.
export function receiptOriginalDigest(uri: string): string | undefined {
  return /\/receipt-sources\/(?:receipt-|transfer-)[^/]+\.heic-([a-f0-9]{64})\.jpg$/.exec(uri)?.[1];
}
