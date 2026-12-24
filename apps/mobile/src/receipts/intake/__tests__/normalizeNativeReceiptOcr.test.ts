import { createNativeReceiptSubmission } from "../createNativeReceiptSubmission.js";
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeReceiptOcrLine, NativeReceiptOcrResult } from '../../../../modules/receipt-ocr/src/ReceiptOcr.types';
import { androidReceiptObservationSubmissionSchema, normalizeNativeReceiptOcr } from "@groceries/contracts";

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

test('v2 keeps a separately boxed tax letter with its price, preserving zero and v1 replay', () => {
  const bounds = box(700, 100, 900, 150);
  for (const pieces of [['1,29', 'A'], ['-1.29', 'B'], ['1,', '29', 'A']]) {
    const text = pieces.join(' ');
    const native = nativeResult([{
      ...nativeLine(text, bounds, pieces.map((piece, i) => element(piece, bounds, i === 0 ? 0 : 1))),
      confidence: 0.99,
    }]);
    const v2 = normalizeNativeReceiptOcr(native);
    assert.deepEqual(v2.issues, []);
    assert.equal(v2.result.observations.length, 1);
    assert.equal(v2.result.observations[0]?.text, text);
    assert.equal(v2.result.observations[0]?.confidence, 0);
    const v1 = normalizeNativeReceiptOcr(native, 1);
    assert.equal(v1.result.observations[0]?.confidence, 0.99);
    assert.equal(v1.issues.length, pieces.length === 2 ? 1 : 0);
  }
});

test('tax summaries and competing amounts do not become product labels or clean charges', () => {
  for (const text of ['A 12,34', 'B 7,00%', '1,30 2,10 A', 'Milch 2,29 B']) {
    const bounds = box(500, 300, 900, 350);
    const line = nativeLine(text, bounds, text.split(' ').map((part) => element(part, bounds)));
    const converted = normalizeNativeReceiptOcr(nativeResult([line]));
    assert.deepEqual(converted.issues, [{ lineId: text, reason: 'ambiguous-amount' }]);
    assert.deepEqual(converted.result.observations.map((entry) => entry.text), [text]);
  }
});

test('only a complete savings notice supported by its elements is excluded from purchase rows', () => {
  const bounds = box(100, 250, 600, 300);
  const text = 'Síe sparen 20% oder 0,40 EUR!';
  const line = nativeLine(text, bounds, text.split(' ').map((part) => element(part, bounds)));
  const total = nativeLine('SUMME', box(100, 700, 400, 750));
  const result = normalizeNativeReceiptOcr(nativeResult([line, total]));
  assert.deepEqual(result.result.observations.map((entry) => entry.text), ['SUMME']);
  assert.deepEqual(result.issues, []);
  for (const changed of [{ ...line, text: text + ' 1,29' }, { ...line, elements: line.elements.slice(1) }]) {
    assert.equal(normalizeNativeReceiptOcr(nativeResult([changed, total])).issues.length, 1);
  }
});

test('edge-crossing native geometry becomes unavailable evidence without admitting invalid wire coordinates', () => {
  const edge = box(100, 1900, 400, 2002);
  const raw = { ...nativeLine('footer', edge), corners: [{ x: 100, y: 2002 }] };
  const submission = createNativeReceiptSubmission({
    intakeId: 'native-edge', purchaseDay: '2026-11-12', sourceContentType: 'image/jpeg',
    sourceSizeBytes: 123, sourceSha256: 'a'.repeat(64),
    native: nativeResult([raw, nativeLine('SUMME', box(100, 1500, 350, 1550))]),
  });
  assert.equal(submission.version, 11);
  for (const derived of [{ pieceContinuation: true }, { printedStockCount: 1 }, { weighed: { grams: 500, paidMinor: 99, priceY: 0.1 } }]) {
    assert.equal(androidReceiptObservationSubmissionSchema.safeParse({
      ...submission, normalized: {
        ...submission.normalized,
        observations: submission.normalized.observations.map(o => ({ ...o, ...derived })),
      },
    }).success, false);
  }
  assert.deepEqual(submission.lines[0], { ...raw, bounds: null, corners: null });
  assert.deepEqual(submission.issues, [{ lineId: 'footer', reason: 'missing-bounds' }]);
  assert.equal(androidReceiptObservationSubmissionSchema.safeParse({
    ...submission, lines: [raw, submission.lines[1]],
  }).success, false);
});

test('v2 checks the parent before splitting label and price and retains a zero parent score', () => {
  const elements = [element('Produkt', box(100, 100, 350, 150), 1), element('1,29', box(750, 100, 900, 150), 1)];
  const line = { ...nativeLine('Produkt 1,29', box(100, 100, 900, 150), elements), confidence: 0 };
  assert.deepEqual(normalizeNativeReceiptOcr(nativeResult([line])).result.observations.map((part) => part.confidence), [0, 0]);
  const disputed = normalizeNativeReceiptOcr(nativeResult([{ ...line, text: 'Produkt 2,59' }]));
  assert.equal(disputed.issues[0]?.reason, 'ambiguous-amount');
  assert.deepEqual(disputed.result.observations.map((part) => part.text), ['Produkt 2,59']);
});

test('empty native boxes retain evidence without inventing a charge location', () => {
  for (const empty of [box(730, 100, 730, 150), box(730, 100, 900, 100)]) {
    const native = nativeResult([
      nativeLine('Milk 2,49', box(100, 100, 900, 150), [
        element('Milk', box(100, 100, 320, 150)), element('2,49', empty, 0),
      ]),
      nativeLine('Tea', box(100, 200, 320, 250)),
      nativeLine('Footer', empty),
    ]);
    const before = structuredClone(native);
    const submission = createNativeReceiptSubmission({
      intakeId: 'native-empty', purchaseDay: '2026-11-12', sourceContentType: 'image/jpeg',
      sourceSizeBytes: 123, sourceSha256: 'a'.repeat(64), native,
    });
    const price = submission.lines[0]!.elements[1]!;
    assert.equal(price.bounds, null);
    assert.equal(price.text, '2,49');
    assert.equal(price.confidence, 0);
    assert.equal(submission.lines[2]!.bounds, null);
    assert.deepEqual(submission.normalized.observations.map(o => o.text), ['Tea']);
    assert.deepEqual(submission.issues.map(i => i.reason), ['missing-bounds', 'missing-bounds']);
    assert.equal(androidReceiptObservationSubmissionSchema.safeParse({ ...submission, lines: native.lines }).success, false);
    assert.deepEqual(native, before);
  }
});
