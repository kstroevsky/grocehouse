import { normalizedReceiptOcrResultSchema } from '@groceries/contracts';
import type { NormalizedReceiptOcrObservation, NormalizedReceiptOcrResult } from '@groceries/domain';
import type {
  NativeReceiptOcrBounds,
  NativeReceiptOcrElement,
  NativeReceiptOcrResult,
} from '../../../modules/receipt-ocr/src/ReceiptOcr.types';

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
export function normalizeNativeReceiptOcr(native: NativeReceiptOcrResult): NativeReceiptOcrNormalization {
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
    const priceElements = elements.filter((element) => amount.test(element.text.trim()));
    const lastElement = elements.at(-1);
    const canSplit = elements.length >= 2 && lastElement != null
      && amount.test(lastElement.text.trim()) && priceElements.length === 1
      && elements.slice(0, -1).some((element) => /[\p{L}]/u.test(element.text));

    const parts = canSplit
      ? [
        { text: elements.slice(0, -1).map((element) => element.text).join(' ').trim(), bounds: unionBoxes(elements.slice(0, -1)), confidence: confidence(elements.slice(0, -1).map((element) => element.confidence)) },
        { text: lastElement.text.trim(), bounds: lastElement.bounds, confidence: confidence([lastElement.confidence]) },
      ]
      : [{ text: line.text.trim(), bounds: line.bounds ?? unionBoxes(elements), confidence: confidence([line.confidence]) }];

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
    if (!canSplit && elements.length >= 2 && anyAmount.test(line.text)
      && /[\p{L}]/u.test(line.text)) {
      issues.push({ lineId: line.id, reason: 'ambiguous-amount' });
    }
  }

  // Fail closed on empty or excessive evidence. Never silently truncate OCR rows.
  const result = normalizedReceiptOcrResultSchema.parse({
    provider: native.engine,
    coordinateSystem: 'normalized-bottom-left',
    observations,
  });
  return { result, issues };
}
