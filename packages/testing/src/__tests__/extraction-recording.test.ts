import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptDraft } from "@groceries/domain";
import type { ExtractionRouteIdentity } from "../extraction.js";
import {
  appendFailedReceiptExtractionRun,
  appendReceiptExtractionRun,
  createFailedReceiptExtractionRun,
  createReceiptExtractionRun,
  type SavedReceiptExtractionCapture,
  type SavedReceiptExtractionFailure,
} from "../extraction-recording.js";
import type { ReceiptCorpusManifest } from "../held-out.js";

const manifest: ReceiptCorpusManifest = {
  version: 1,
  receipts: [
    {
      receiptId: "receipt-development-1",
      retailerScope: "kaufland-nuernberg",
      split: "development",
      sourceKind: "real_redacted",
      sourceRef: "private/development/receipt-development-1.jpg",
      sourceSha256: "1".padStart(64, "0"),
      frozenAt: "2026-11-27T10:00:00.000Z",
      shoppingContext: "repeat",
      eligibleStockLineIds: [],
      repeatAliasEligibleLineIds: [],
      groundTruthByLineId: {},
      extractionGroundTruth: {
        printedTotalMinor: 258,
        lines: [
          { lineId: "line-stock", rawText: "Tomaten 500g", role: "stock", paidAmountMinor: 298 },
          { lineId: "line-discount", rawText: "K Card Rabatt", role: "discount", paidAmountMinor: -40 },
        ],
      },
    },
  ],
};

const route: ExtractionRouteIdentity = {
  routeId: "vision-macos",
  provider: "vision-macos",
  parserVersion: "p1-ordered-columns-v1",
};

function capture(lines?: ReceiptDraft["lines"]): SavedReceiptExtractionCapture {
  return {
    extractionRunStartedAt: "2026-11-27T11:00:00.000Z",
    elapsedMs: 6_268,
    draft: {
      id: "draft-1",
      storeName: "Kaufland",
      purchasedAt: "2026-11-12T23:17:17.000Z",
      currency: "EUR",
      printedTotal: { minor: 258, currency: "EUR" },
      parser: { provider: "vision-macos", version: "p1-ordered-columns-v1" },
      lines: lines ?? [
        {
          id: "line-1",
          sequence: 1,
          rawText: "Tomate 500g",
          role: "stock",
          paidAmount: { minor: 298, currency: "EUR" },
          acquisitionQuantity: { value: 2, unit: "piece" },
          packageQuantity: { value: 500, unit: "g" },
          explicitCount: 2,
        },
        {
          id: "line-2",
          sequence: 2,
          rawText: "K Card Rabatt",
          role: "discount",
          paidAmount: { minor: -40, currency: "EUR" },
        },
      ],
    },
  };
}

function failureCapture(overrides: Partial<SavedReceiptExtractionFailure> = {}): SavedReceiptExtractionFailure {
  return {
    extractionRunStartedAt: "2026-11-27T11:00:00.000Z",
    elapsedMs: 4_200,
    errorText: "Receipt line sum does not reconcile to printed total",
    ...overrides,
  };
}

test("converts a saved draft into a sequence-aligned extraction run", () => {
  const run = createReceiptExtractionRun(manifest, "receipt-development-1", capture(), route, "sequence");

  assert.equal(run.elapsedMs, 6_268);
  assert.equal(run.reviewDurationMs, null);
  assert.equal(run.manualCorrections, null);
  assert.deepEqual(run.lines.map((line) => line.groundTruthLineId), ["line-stock", "line-discount"]);
  assert.equal(run.lines[0]?.rawText, "Tomate 500g");
  assert.deepEqual(run.lines[0]?.packageQuantity, { value: 500, unit: "g" });
  assert.equal(run.lines[0]?.explicitCount, 2);
});

test("can preserve draft rows without claiming an alignment", () => {
  const run = createReceiptExtractionRun(manifest, "receipt-development-1", capture(), route, "unaligned");
  assert.deepEqual(run.lines.map((line) => line.groundTruthLineId), [null, null]);
});

test("records a failed extraction attempt without inventing receipt output", () => {
  const run = createFailedReceiptExtractionRun(
    manifest,
    "receipt-development-1",
    failureCapture(),
    route,
  );

  assert.equal(run.state, "failed");
  assert.equal(run.elapsedMs, 4_200);
  assert.equal(run.printedTotalMinor, null);
  assert.deepEqual(run.lines, []);
  assert.equal(run.errorText, "Receipt line sum does not reconcile to printed total");
});

test("failed extraction append reuses scorer validation", () => {
  const runs = appendFailedReceiptExtractionRun(
    manifest,
    [],
    "receipt-development-1",
    failureCapture(),
    route,
  );
  assert.equal(runs.length, 1);
  assert.throws(
    () => appendFailedReceiptExtractionRun(
      manifest,
      [],
      "receipt-development-1",
      failureCapture({ errorText: "" }),
      route,
    ),
    /failed run errorText/,
  );
});

test("sequence alignment rejects a different number of run and truth rows", () => {
  assert.throws(
    () => createReceiptExtractionRun(
      manifest,
      "receipt-development-1",
      capture(capture().draft.lines.slice(0, 1)),
      route,
      "sequence",
    ),
    /sequence alignment requires equal run and ground-truth line counts/,
  );
});

test("route provider and parser identity must match the saved draft", () => {
  assert.throws(
    () => createReceiptExtractionRun(
      manifest,
      "receipt-development-1",
      capture(),
      { ...route, parserVersion: "p1-ordered-columns-v2" },
      "sequence",
    ),
    /route parser version .* does not match draft parser version/,
  );
});

test("append validates freeze time and duplicate route records through the scorer", () => {
  const runs = appendReceiptExtractionRun(
    manifest,
    [],
    "receipt-development-1",
    capture(),
    route,
    "sequence",
  );
  assert.equal(runs.length, 1);
  assert.throws(
    () => appendReceiptExtractionRun(
      manifest,
      runs,
      "receipt-development-1",
      capture(),
      route,
      "sequence",
    ),
    /duplicate extraction run for route vision-macos/,
  );
  assert.throws(
    () => appendReceiptExtractionRun(
      manifest,
      [],
      "receipt-development-1",
      { ...capture(), extractionRunStartedAt: "2026-11-27T09:59:59.000Z" },
      route,
      "sequence",
    ),
    /extraction run started before extraction ground truth was frozen/,
  );
});
