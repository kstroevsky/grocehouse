import assert from "node:assert/strict";
import test from "node:test";
import type { ReceiptCorpusEntry, ReceiptCorpusManifest } from "../held-out.js";
import { scoreReceiptExtractionCorpus, type ReceiptExtractionRun } from "../extraction.js";

function sha(index: number): string {
  return index.toString(16).padStart(64, "0");
}

function receipt(overrides: Partial<ReceiptCorpusEntry> = {}): ReceiptCorpusEntry {
  return {
    receiptId: "receipt-development-1",
    retailerScope: "kaufland-nuernberg",
    split: "development",
    sourceKind: "real_redacted",
    sourceRef: "private/development/receipt-development-1.jpg",
    sourceSha256: sha(1),
    frozenAt: "2026-11-27T10:00:00.000Z",
    shoppingContext: "repeat",
    eligibleStockLineIds: ["line-stock"],
    repeatAliasEligibleLineIds: ["line-stock"],
    groundTruthByLineId: { "line-stock": { identity: "known", productId: "product-stock" } },
    extractionGroundTruth: {
      printedTotalMinor: 298,
      lines: [
        {
          lineId: "line-stock",
          rawText: "Romatomaten 500g",
          role: "stock",
          paidAmountMinor: 298,
          explicitCount: 2,
          packageQuantity: { value: 500, unit: "g" },
        },
      ],
    },
    ...overrides,
  };
}

function run(overrides: Partial<ReceiptExtractionRun> = {}): ReceiptExtractionRun {
  return {
    receiptId: "receipt-development-1",
    extractionRunStartedAt: "2026-11-27T11:00:00.000Z",
    route: {
      routeId: "vision-macos",
      provider: "vision-macos",
      parserVersion: "p1-ordered-columns-v1",
    },
    state: "completed",
    elapsedMs: 7_061,
    reviewDurationMs: 1_500,
    manualCorrections: 0,
    printedTotalMinor: 298,
    lines: [
      {
        groundTruthLineId: "line-stock",
        rawText: "Romatomaten 500g",
        role: "stock",
        paidAmountMinor: 298,
        explicitCount: 2,
        packageQuantity: { value: 500, unit: "g" },
      },
    ],
    ...overrides,
  };
}

test("scores same-image extraction routes independently from matcher identity", () => {
  const manifest: ReceiptCorpusManifest = { version: 1, receipts: [receipt()] };
  const successful = run({ cost: { amount: 0.01, currency: "EUR" } });
  const failed = run({
    route: {
      routeId: "qwen-vllm",
      provider: "vllm",
      parserVersion: "structured-v1",
      model: "Qwen3-VL-4B-Instruct-4bit",
      promptVersion: "receipt-v2",
    },
    state: "failed",
    elapsedMs: 600_000,
    reviewDurationMs: 0,
    manualCorrections: 0,
    printedTotalMinor: null,
    lines: [],
    errorText: "inference timeout",
  });

  const result = scoreReceiptExtractionCorpus(manifest, [successful, failed], "development");
  const qwen = result.routes.find((route) => route.route.routeId === "qwen-vllm");
  const vision = result.routes.find((route) => route.route.routeId === "vision-macos");

  assert.equal(result.eligibleReceipts, 1);
  assert.equal(vision?.completedRuns, 1);
  assert.equal(vision?.monetaryLineRecall, 1);
  assert.equal(vision?.exactTextRate, 1);
  assert.equal(vision?.exactRoleRate, 1);
  assert.equal(vision?.exactPaidAmountRate, 1);
  assert.equal(vision?.exactPackageQuantityRate, 1);
  assert.equal(vision?.exactExplicitCountRate, 1);
  assert.equal(vision?.printedTotalAccuracy, 1);
  assert.equal(vision?.reconciliationRate, 1);
  assert.equal(vision?.lineOrderPreservedRate, 1);
  assert.deepEqual(vision?.costs, { EUR: 0.01 });
  assert.equal(qwen?.failedRuns, 1);
  assert.equal(qwen?.monetaryLineRecall, 0);
  assert.equal(qwen?.unmatchedLines, 1);
  assert.equal(qwen?.lineOrderPreservedRate, 0);
});

test("keeps unmeasured review effort distinct from measured zero corrections", () => {
  const result = scoreReceiptExtractionCorpus(
    { version: 1, receipts: [receipt()] },
    [run({ reviewDurationMs: null, manualCorrections: null })],
    "development",
  );
  const vision = result.routes[0];

  assert.equal(vision?.reviewDurationMs, null);
  assert.equal(vision?.averageReviewDurationMs, null);
  assert.equal(vision?.manualCorrections, null);
  assert.equal(vision?.receipts[0]?.reviewDurationMs, null);
  assert.equal(vision?.receipts[0]?.manualCorrections, null);
});

test("requires review duration and correction count to be measured together", () => {
  assert.throws(
    () => scoreReceiptExtractionCorpus(
      { version: 1, receipts: [receipt()] },
      [run({ reviewDurationMs: null })],
      "development",
    ),
    /reviewDurationMs and manualCorrections must both be measured or both be null/,
  );
});

test("reports unmatched, spurious, transcription, role, quantity, and money errors", () => {
  const twoLineReceipt = receipt({
    extractionGroundTruth: {
      printedTotalMinor: 258,
      lines: [
        {
          lineId: "line-stock",
          rawText: "Tomaten 500g",
          role: "stock",
          paidAmountMinor: 298,
          explicitCount: 2,
          packageQuantity: { value: 500, unit: "g" },
        },
        {
          lineId: "line-discount",
          rawText: "K Card Rabatt",
          role: "discount",
          paidAmountMinor: -40,
        },
      ],
    },
  });
  const result = scoreReceiptExtractionCorpus(
    { version: 1, receipts: [twoLineReceipt] },
    [run({
      printedTotalMinor: 300,
      lines: [
        {
          groundTruthLineId: "line-stock",
          rawText: "Tomate 500g",
          role: "discount",
          paidAmountMinor: 300,
          explicitCount: 1,
          packageQuantity: { value: 0.5, unit: "kg" },
        },
        {
          groundTruthLineId: null,
          rawText: "unexpected row",
          role: "stock",
          paidAmountMinor: 10,
        },
      ],
    })],
    "development",
  );
  const score = result.routes[0];

  assert.equal(score?.annotatedLines, 2);
  assert.equal(score?.matchedLines, 1);
  assert.equal(score?.monetaryLineRecall, 0.5);
  assert.equal(score?.unmatchedLines, 1);
  assert.equal(score?.spuriousLines, 1);
  assert.equal(score?.exactText, 0);
  assert.equal(score?.exactRole, 0);
  assert.equal(score?.exactPaidAmount, 0);
  assert.equal(score?.exactPackageQuantity, 0);
  assert.equal(score?.exactExplicitCount, 0);
  assert.equal(score?.printedTotalAccuracy, 0);
  assert.equal(score?.reconciliationRate, 0);
});

test("rejects extraction runs recorded before frozen benchmark truth", () => {
  const manifest: ReceiptCorpusManifest = { version: 1, receipts: [receipt()] };
  assert.throws(
    () => scoreReceiptExtractionCorpus(manifest, [run({ extractionRunStartedAt: "2026-11-27T09:59:59.000Z" })], "development"),
    /extraction run started before extraction ground truth was frozen/,
  );
});

test("rejects duplicate alignment to the same annotated receipt row", () => {
  const manifest: ReceiptCorpusManifest = { version: 1, receipts: [receipt()] };
  const duplicate = run({
    lines: [
      run().lines[0]!,
      { ...run().lines[0]!, rawText: "duplicate OCR row" },
    ],
  });
  assert.throws(
    () => scoreReceiptExtractionCorpus(manifest, [duplicate], "development"),
    /aligns ground-truth line line-stock more than once/,
  );
});

test("reports reversed aligned rows as an order error", () => {
  const manifest: ReceiptCorpusManifest = {
    version: 1,
    receipts: [receipt({
      extractionGroundTruth: {
        printedTotalMinor: 258,
        lines: [
          { lineId: "line-stock", rawText: "Tomaten", role: "stock", paidAmountMinor: 298 },
          { lineId: "line-discount", rawText: "Rabatt", role: "discount", paidAmountMinor: -40 },
        ],
      },
    })],
  };
  const reversed = run({
    printedTotalMinor: 258,
    lines: [
      { groundTruthLineId: "line-discount", rawText: "Rabatt", role: "discount", paidAmountMinor: -40 },
      { groundTruthLineId: "line-stock", rawText: "Tomaten", role: "stock", paidAmountMinor: 298 },
    ],
  });

  const result = scoreReceiptExtractionCorpus(manifest, [reversed], "development");
  assert.equal(result.routes[0]?.lineOrderPreservedRate, 0);
});

test("requires a route ID to keep one frozen provider/model/prompt/parser identity", () => {
  const secondReceipt = receipt({
    receiptId: "receipt-development-2",
    sourceRef: "private/development/receipt-development-2.jpg",
    sourceSha256: sha(2),
  });
  const manifest: ReceiptCorpusManifest = { version: 1, receipts: [receipt(), secondReceipt] };
  const firstRun = run();
  const changedRouteRun = run({
    receiptId: secondReceipt.receiptId,
    route: {
      routeId: "vision-macos",
      provider: "vision-macos",
      parserVersion: "p1-ordered-columns-v2",
    },
  });

  assert.throws(
    () => scoreReceiptExtractionCorpus(manifest, [firstRun, changedRouteRun], "development"),
    /changes provider\/model\/prompt\/parser identity across runs/,
  );
});
