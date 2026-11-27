import type { ReceiptDraft } from "@groceries/domain";
import {
  scoreReceiptExtractionCorpus,
  type ExtractionCorpusSplit,
  type ExtractionRouteIdentity,
  type ReceiptExtractionLineRun,
  type ReceiptExtractionRun,
} from "./extraction.js";
import type { ReceiptCorpusEntry, ReceiptCorpusManifest } from "./held-out.js";

export type ExtractionAlignmentMode = "sequence" | "unaligned";

export interface SavedReceiptExtractionCapture {
  extractionRunStartedAt: string;
  elapsedMs: number;
  draft: ReceiptDraft;
}

export interface SavedReceiptExtractionFailure {
  extractionRunStartedAt: string;
  elapsedMs: number;
  errorText: string;
}

function requireReceipt(manifest: ReceiptCorpusManifest, receiptId: string): ReceiptCorpusEntry {
  const receipt = manifest.receipts.find((candidate) => candidate.receiptId === receiptId);
  if (!receipt) throw new Error(`Receipt corpus does not contain ${receiptId}`);
  if (!receipt.extractionGroundTruth) throw new Error(`${receiptId}: extraction ground truth is required before recording a run`);
  if (receipt.split !== "development" && receipt.split !== "heldout") {
    throw new Error(`${receiptId}: extraction runs can only be recorded for development or heldout receipts`);
  }
  return receipt;
}

function alignedLineIds(
  receipt: ReceiptCorpusEntry,
  capture: SavedReceiptExtractionCapture,
  alignmentMode: ExtractionAlignmentMode,
): Array<string | null> {
  if (alignmentMode === "unaligned") return capture.draft.lines.map(() => null);

  const truth = receipt.extractionGroundTruth!;
  if (capture.draft.lines.length !== truth.lines.length) {
    throw new Error(
      `${receipt.receiptId}: sequence alignment requires equal run and ground-truth line counts `
      + `(${capture.draft.lines.length} run, ${truth.lines.length} ground truth)`,
    );
  }
  return truth.lines.map((line) => line.lineId);
}

function benchmarkLine(
  line: ReceiptDraft["lines"][number],
  groundTruthLineId: string | null,
): ReceiptExtractionLineRun {
  return {
    groundTruthLineId,
    rawText: line.rawText,
    role: line.role,
    paidAmountMinor: line.paidAmount.minor,
    ...(line.acquisitionQuantity === undefined ? {} : { acquisitionQuantity: line.acquisitionQuantity }),
    ...(line.packageQuantity === undefined ? {} : { packageQuantity: line.packageQuantity }),
    ...(line.explicitCount === undefined ? {} : { explicitCount: line.explicitCount }),
  };
}

export function createReceiptExtractionRun(
  manifest: ReceiptCorpusManifest,
  receiptId: string,
  capture: SavedReceiptExtractionCapture,
  route: ExtractionRouteIdentity,
  alignmentMode: ExtractionAlignmentMode,
): ReceiptExtractionRun {
  const receipt = requireReceipt(manifest, receiptId);
  if (capture.draft.parser.provider !== route.provider) {
    throw new Error(
      `${receiptId}: route provider ${route.provider} does not match draft provider ${capture.draft.parser.provider}`,
    );
  }
  if (capture.draft.parser.version !== route.parserVersion) {
    throw new Error(
      `${receiptId}: route parser version ${route.parserVersion} does not match draft parser version ${capture.draft.parser.version}`,
    );
  }

  const lineIds = alignedLineIds(receipt, capture, alignmentMode);
  return {
    receiptId,
    extractionRunStartedAt: capture.extractionRunStartedAt,
    route,
    state: "completed",
    elapsedMs: capture.elapsedMs,
    reviewDurationMs: null,
    manualCorrections: null,
    printedTotalMinor: capture.draft.printedTotal?.minor ?? null,
    lines: capture.draft.lines.map((line, index) => benchmarkLine(line, lineIds[index] ?? null)),
  };
}

export function createFailedReceiptExtractionRun(
  manifest: ReceiptCorpusManifest,
  receiptId: string,
  failure: SavedReceiptExtractionFailure,
  route: ExtractionRouteIdentity,
): ReceiptExtractionRun {
  requireReceipt(manifest, receiptId);
  return {
    receiptId,
    extractionRunStartedAt: failure.extractionRunStartedAt,
    route,
    state: "failed",
    elapsedMs: failure.elapsedMs,
    reviewDurationMs: null,
    manualCorrections: null,
    printedTotalMinor: null,
    lines: [],
    errorText: failure.errorText,
  };
}

function appendValidatedRun(
  manifest: ReceiptCorpusManifest,
  existingRuns: ReceiptExtractionRun[],
  receiptId: string,
  run: ReceiptExtractionRun,
): ReceiptExtractionRun[] {
  const receipt = requireReceipt(manifest, receiptId);
  const runs = [...existingRuns, run];
  scoreReceiptExtractionCorpus(manifest, runs, receipt.split as ExtractionCorpusSplit);
  return runs;
}

export function appendReceiptExtractionRun(
  manifest: ReceiptCorpusManifest,
  existingRuns: ReceiptExtractionRun[],
  receiptId: string,
  capture: SavedReceiptExtractionCapture,
  route: ExtractionRouteIdentity,
  alignmentMode: ExtractionAlignmentMode,
): ReceiptExtractionRun[] {
  const run = createReceiptExtractionRun(manifest, receiptId, capture, route, alignmentMode);
  return appendValidatedRun(manifest, existingRuns, receiptId, run);
}

export function appendFailedReceiptExtractionRun(
  manifest: ReceiptCorpusManifest,
  existingRuns: ReceiptExtractionRun[],
  receiptId: string,
  failure: SavedReceiptExtractionFailure,
  route: ExtractionRouteIdentity,
): ReceiptExtractionRun[] {
  const run = createFailedReceiptExtractionRun(manifest, receiptId, failure, route);
  return appendValidatedRun(manifest, existingRuns, receiptId, run);
}
