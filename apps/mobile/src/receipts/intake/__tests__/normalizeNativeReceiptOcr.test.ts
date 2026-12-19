import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeReceiptOcrLine, NativeReceiptOcrResult } from '../../../../modules/receipt-ocr/src/ReceiptOcr.types';
import { normalizeNativeReceiptOcr } from "@groceries/contracts";

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

function nativeLine(text: string, bounds: ReturnType<typeof box> | null, elements: NativeReceiptOcrLine['elements'] = []): NativeReceiptOcrLine {
  return { id: text, text, bounds, corners: null, confidence: null, elements };
}

function nativeResult(lines: NativeReceiptOcrLine[]): NativeReceiptOcrResult {
  return {
    engine: 'mlkit-latin-bundled',
    imageWidth: 1000,
    imageHeight: 2000,
    rotationDegrees: 0,
    coordinateSystem: 'mlkit-image-pixels',
    lines,
  };
}

function element(text: string, bounds: ReturnType<typeof box> | null, confidence: number | null = null) {
  return { id: text, text, bounds, corners: null, confidence };
}

test('upright ML Kit lines normalize once to bottom-left parser coordinates', () => {
  const converted = normalizeNativeReceiptOcr(nativeResult([
    nativeLine('SUMME', box(100, 1700, 400, 1800)),
  ]));
  assert.deepEqual(converted.issues, []);
  assert.deepEqual(converted.result.observations, [{
    text: 'SUMME', page: 0, x: 0.1, y: 0.1, width: 0.3, height: 0.05,
  }]);
  assert.equal(converted.result.coordinateSystem, 'normalized-bottom-left');
  assert.equal(converted.result.provider, 'android-mlkit-latin');
});

test('a single ML Kit line with separate amount geometry produces exactly two parser rows', () => {
  const converted = normalizeNativeReceiptOcr(nativeResult([
    nativeLine('Bio Milch 1,29', box(100, 100, 900, 140), [
      element('Bio', box(100, 100, 170, 140), 0.92),
      element('Milch', box(180, 100, 390, 140), null),
      element('1,29', box(750, 100, 900, 140), 0),
    ]),
  ]));
  assert.equal(converted.result.observations.length, 2);
  assert.equal(converted.result.observations[0]?.text, 'Bio Milch');
  assert.equal(converted.result.observations[0]?.confidence, 0.92);
  assert.equal(converted.result.observations[0]?.width, 0.29);
  assert.equal(converted.result.observations[1]?.text, '1,29');
  assert.equal(converted.result.observations[1]?.confidence, 0);
  assert.equal(converted.result.observations[1]?.x, 0.75);
  assert.deepEqual(converted.issues, []);
});

test('missing half of an amount pair never leaves an orphan candidate for automatic pairing', () => {
  const converted = normalizeNativeReceiptOcr(nativeResult([
    nativeLine('Produkt 2,49', box(100, 100, 850, 150), [
      element('Produkt', box(100, 100, 350, 150)),
      element('2,49', null),
    ]),
    nativeLine('SUMME', box(100, 1700, 400, 1800)),
  ]));
  assert.deepEqual(converted.result.observations.map((observation) => observation.text), ['SUMME']);
  assert.deepEqual(converted.issues, [{ lineId: 'Produkt 2,49', reason: 'missing-bounds' }]);
});

test('two plausible charges on one line are kept as ambiguous review evidence', () => {
  const converted = normalizeNativeReceiptOcr(nativeResult([
    nativeLine('Milch 1,29 2,58', box(100, 100, 900, 150), [
      element('Milch', box(100, 100, 350, 150)),
      element('1,29', box(500, 100, 630, 150)),
      element('2,58', box(750, 100, 900, 150)),
    ]),
  ]));
  assert.deepEqual(converted.result.observations.map((observation) => observation.text), ['Milch 1,29 2,58']);
  assert.deepEqual(converted.issues, [{ lineId: 'Milch 1,29 2,58', reason: 'ambiguous-amount' }]);
});

test('a single unlocated item and invalid pixels fail rather than invent coordinates', () => {
  assert.throws(() => normalizeNativeReceiptOcr(nativeResult([nativeLine('Milch', null)])));
  assert.throws(() => normalizeNativeReceiptOcr(nativeResult([nativeLine('Milch', box(-1, 0, 200, 30))])));
});

test('non-upright and invalid image dimensions require explicit coordinate handling', () => {
  const sample = nativeResult([nativeLine('SUMME', box(100, 1700, 400, 1800))]);
  assert.throws(() => normalizeNativeReceiptOcr({ ...sample, rotationDegrees: 90 }), /geometry/);
  assert.throws(() => normalizeNativeReceiptOcr({ ...sample, imageWidth: Number.NaN }), /geometry/);
});

test('too many positioned OCR rows are rejected without truncation', () => {
  assert.throws(() => normalizeNativeReceiptOcr(nativeResult(
    Array.from({ length: 501 }, (_, index) => nativeLine(`Zeile ${index}`, box(1, index, 30, index + 10))),
  )));
});
