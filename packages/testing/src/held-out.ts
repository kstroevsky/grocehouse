import type { Quantity, ReceiptLineRole } from "@groceries/domain";

export const P2_HELD_OUT_REQUIREMENTS = {
  minimumReceipts: 25,
  maximumReceipts: 40,
  minimumRetailers: 3,
  maximumRetailers: 4,
} as const;

export type CorpusSplit = "train" | "development" | "heldout";
export type CorpusSourceKind = "real_redacted" | "synthetic";
export type ShoppingContext = "first_time" | "repeat" | "unfamiliar_retailer";

export type FrozenLineGroundTruth =
  | { identity: "known"; productId: string }
  | { identity: "unknown" };

export interface ReceiptExtractionGroundTruthLine {
  lineId: string;
  rawText: string;
  role: ReceiptLineRole;
  paidAmountMinor: number;
  acquisitionQuantity?: Quantity;
  packageQuantity?: Quantity;
  explicitCount?: number;
}

export interface ReceiptExtractionGroundTruth {
  printedTotalMinor: number | null;
  lines: ReceiptExtractionGroundTruthLine[];
}

export interface ReceiptCorpusEntry {
  receiptId: string;
  retailerScope: string;
  split: CorpusSplit;
  sourceKind: CorpusSourceKind;
  sourceRef: string;
  sourceSha256: string;
  frozenAt: string;
  shoppingContext: ShoppingContext;
  eligibleStockLineIds: string[];
  repeatAliasEligibleLineIds: string[];
  groundTruthByLineId: Record<string, FrozenLineGroundTruth>;
  extractionGroundTruth?: ReceiptExtractionGroundTruth;
}

export interface ReceiptCorpusManifest {
  version: 1;
  receipts: ReceiptCorpusEntry[];
}

export type AutomaticPreselectionSource = "retailer_alias" | "history" | "catalog" | "external" | "other";

export interface HeldOutLineRun {
  lineId: string;
  preselection: null | {
    productId: string;
    source: AutomaticPreselectionSource;
  };
  finalProductId: string | null;
  corrections: number;
}

export interface HeldOutReceiptRun {
  receiptId: string;
  matcherRunStartedAt: string;
  matcherVersion: string;
  reviewDurationMs: number;
  manualActions: number;
  lines: HeldOutLineRun[];
}

export interface ReceiptScore {
  receiptId: string;
  retailerScope: string;
  shoppingContext: ShoppingContext;
  eligibleStockLines: number;
  preselectedCount: number;
  correctPreselected: number;
  wrongPreselected: number;
  unscorablePreselected: number;
  unresolved: number;
  corrections: number;
  repeatAliasEligible: number;
  repeatAliasHits: number;
  repeatAliasCorrectHits: number;
  repeatAliasWrongHits: number;
  manualActions: number;
  reviewDurationMs: number;
}

export interface HeldOutCorpusScore {
  gateStatus: "open" | "pass" | "fail";
  reasons: string[];
  corpus: {
    heldOutReceipts: number;
    retailers: number;
    realRedactedReceipts: number;
    completeRuns: number;
  };
  aggregate: {
    eligibleStockLines: number;
    preselectedCount: number;
    automaticPreselectionCoverage: number | null;
    correctPreselected: number;
    wrongPreselected: number;
    unscorablePreselected: number;
    falsePreselectionRate: number | null;
    unresolved: number;
    corrections: number;
    repeatAliasEligible: number;
    repeatAliasHits: number;
    repeatAliasHitRate: number | null;
    repeatAliasCorrectHits: number;
    repeatAliasWrongHits: number;
    manualActions: number;
    reviewDurationMs: number;
    averageReviewDurationMs: number | null;
  };
  receipts: ReceiptScore[];
}

function assertIsoDate(value: string, label: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`${label} must be an ISO date`);
  return timestamp;
}

function assertUnique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`${label} must not contain duplicates`);
}

function assertSha256(value: string, label: string): void {
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error(`${label} must be a SHA-256 hex digest`);
}

export function validateReceiptCorpusManifest(manifest: ReceiptCorpusManifest): void {
  if (manifest.version !== 1) throw new Error("Unsupported receipt corpus manifest version");

  assertUnique(manifest.receipts.map((receipt) => receipt.receiptId), "receiptId values");
  assertUnique(manifest.receipts.map((receipt) => receipt.sourceSha256), "sourceSha256 values across train/development/heldout splits");

  for (const receipt of manifest.receipts) {
    if (!receipt.receiptId.trim()) throw new Error("receiptId must not be empty");
    if (!receipt.retailerScope.trim()) throw new Error(`${receipt.receiptId}: retailerScope must not be empty`);
    if (!receipt.sourceRef.trim()) throw new Error(`${receipt.receiptId}: sourceRef must not be empty`);
    assertSha256(receipt.sourceSha256, `${receipt.receiptId}: sourceSha256`);
    assertIsoDate(receipt.frozenAt, `${receipt.receiptId}: frozenAt`);
    assertUnique(receipt.eligibleStockLineIds, `${receipt.receiptId}: eligibleStockLineIds`);
    assertUnique(receipt.repeatAliasEligibleLineIds, `${receipt.receiptId}: repeatAliasEligibleLineIds`);

    const eligible = new Set(receipt.eligibleStockLineIds);
    for (const lineId of receipt.repeatAliasEligibleLineIds) {
      if (!eligible.has(lineId)) throw new Error(`${receipt.receiptId}: repeat-alias line ${lineId} is not an eligible stock line`);
    }

    for (const lineId of Object.keys(receipt.groundTruthByLineId)) {
      if (!eligible.has(lineId)) throw new Error(`${receipt.receiptId}: ground truth contains non-eligible line ${lineId}`);
    }

    if (receipt.split === "heldout") {
      if (receipt.sourceKind !== "real_redacted") {
        throw new Error(`${receipt.receiptId}: held-out receipts must be real_redacted`);
      }
      for (const lineId of receipt.eligibleStockLineIds) {
        if (!receipt.groundTruthByLineId[lineId]) {
          throw new Error(`${receipt.receiptId}: held-out line ${lineId} is missing frozen ground truth`);
        }
      }
    }
  }
}

function scoreReceipt(receipt: ReceiptCorpusEntry, run: HeldOutReceiptRun): ReceiptScore {
  const frozenAt = assertIsoDate(receipt.frozenAt, `${receipt.receiptId}: frozenAt`);
  const matcherStartedAt = assertIsoDate(run.matcherRunStartedAt, `${receipt.receiptId}: matcherRunStartedAt`);
  if (matcherStartedAt < frozenAt) {
    throw new Error(`${receipt.receiptId}: matcher run started before held-out eligibility and ground truth were frozen`);
  }
  if (!run.matcherVersion.trim()) throw new Error(`${receipt.receiptId}: matcherVersion must not be empty`);
  if (!Number.isFinite(run.reviewDurationMs) || run.reviewDurationMs < 0) throw new Error(`${receipt.receiptId}: invalid reviewDurationMs`);
  if (!Number.isInteger(run.manualActions) || run.manualActions < 0) throw new Error(`${receipt.receiptId}: invalid manualActions`);

  assertUnique(run.lines.map((line) => line.lineId), `${receipt.receiptId}: run line IDs`);
  const runByLine = new Map(run.lines.map((line) => [line.lineId, line]));
  const eligible = new Set(receipt.eligibleStockLineIds);
  for (const line of run.lines) {
    if (!eligible.has(line.lineId)) throw new Error(`${receipt.receiptId}: run contains non-eligible line ${line.lineId}`);
    if (!Number.isInteger(line.corrections) || line.corrections < 0) throw new Error(`${receipt.receiptId}/${line.lineId}: invalid corrections`);
  }
  for (const lineId of receipt.eligibleStockLineIds) {
    if (!runByLine.has(lineId)) throw new Error(`${receipt.receiptId}: run is missing eligible line ${lineId}`);
  }

  const repeatEligible = new Set(receipt.repeatAliasEligibleLineIds);
  const score: ReceiptScore = {
    receiptId: receipt.receiptId,
    retailerScope: receipt.retailerScope,
    shoppingContext: receipt.shoppingContext,
    eligibleStockLines: receipt.eligibleStockLineIds.length,
    preselectedCount: 0,
    correctPreselected: 0,
    wrongPreselected: 0,
    unscorablePreselected: 0,
    unresolved: 0,
    corrections: 0,
    repeatAliasEligible: receipt.repeatAliasEligibleLineIds.length,
    repeatAliasHits: 0,
    repeatAliasCorrectHits: 0,
    repeatAliasWrongHits: 0,
    manualActions: run.manualActions,
    reviewDurationMs: run.reviewDurationMs,
  };

  for (const lineId of receipt.eligibleStockLineIds) {
    const line = runByLine.get(lineId)!;
    const truth = receipt.groundTruthByLineId[lineId]!;
    score.corrections += line.corrections;
    if (line.finalProductId === null) score.unresolved += 1;

    if (line.preselection) {
      score.preselectedCount += 1;
      if (truth.identity === "unknown") score.unscorablePreselected += 1;
      else if (truth.productId === line.preselection.productId) score.correctPreselected += 1;
      else score.wrongPreselected += 1;
    }

    if (repeatEligible.has(lineId) && line.preselection?.source === "retailer_alias") {
      score.repeatAliasHits += 1;
      if (truth.identity === "known" && truth.productId === line.preselection.productId) score.repeatAliasCorrectHits += 1;
      else if (truth.identity === "known") score.repeatAliasWrongHits += 1;
    }
  }

  return score;
}

export function scoreHeldOutCorpus(manifest: ReceiptCorpusManifest, runs: HeldOutReceiptRun[]): HeldOutCorpusScore {
  validateReceiptCorpusManifest(manifest);
  assertUnique(runs.map((run) => run.receiptId), "held-out run receiptId values");

  const heldOut = manifest.receipts.filter((receipt) => receipt.split === "heldout");
  const heldOutIds = new Set(heldOut.map((receipt) => receipt.receiptId));
  for (const run of runs) {
    if (!heldOutIds.has(run.receiptId)) throw new Error(`${run.receiptId}: run does not belong to the held-out split`);
  }

  const runsByReceipt = new Map(runs.map((run) => [run.receiptId, run]));
  const receipts = heldOut.flatMap((receipt) => {
    const run = runsByReceipt.get(receipt.receiptId);
    return run ? [scoreReceipt(receipt, run)] : [];
  });

  const heldOutRetailers = new Set(heldOut.map((receipt) => receipt.retailerScope));
  const realRedactedReceipts = heldOut.filter((receipt) => receipt.sourceKind === "real_redacted").length;
  const aggregate = receipts.reduce(
    (totals, receipt) => {
      totals.eligibleStockLines += receipt.eligibleStockLines;
      totals.preselectedCount += receipt.preselectedCount;
      totals.correctPreselected += receipt.correctPreselected;
      totals.wrongPreselected += receipt.wrongPreselected;
      totals.unscorablePreselected += receipt.unscorablePreselected;
      totals.unresolved += receipt.unresolved;
      totals.corrections += receipt.corrections;
      totals.repeatAliasEligible += receipt.repeatAliasEligible;
      totals.repeatAliasHits += receipt.repeatAliasHits;
      totals.repeatAliasCorrectHits += receipt.repeatAliasCorrectHits;
      totals.repeatAliasWrongHits += receipt.repeatAliasWrongHits;
      totals.manualActions += receipt.manualActions;
      totals.reviewDurationMs += receipt.reviewDurationMs;
      return totals;
    },
    {
      eligibleStockLines: 0,
      preselectedCount: 0,
      correctPreselected: 0,
      wrongPreselected: 0,
      unscorablePreselected: 0,
      unresolved: 0,
      corrections: 0,
      repeatAliasEligible: 0,
      repeatAliasHits: 0,
      repeatAliasCorrectHits: 0,
      repeatAliasWrongHits: 0,
      manualActions: 0,
      reviewDurationMs: 0,
    },
  );

  const reasons: string[] = [];
  if (heldOut.length < P2_HELD_OUT_REQUIREMENTS.minimumReceipts || heldOut.length > P2_HELD_OUT_REQUIREMENTS.maximumReceipts) {
    reasons.push(`held-out corpus must contain ${P2_HELD_OUT_REQUIREMENTS.minimumReceipts}-${P2_HELD_OUT_REQUIREMENTS.maximumReceipts} receipts; found ${heldOut.length}`);
  }
  if (heldOutRetailers.size < P2_HELD_OUT_REQUIREMENTS.minimumRetailers || heldOutRetailers.size > P2_HELD_OUT_REQUIREMENTS.maximumRetailers) {
    reasons.push(`held-out corpus must cover ${P2_HELD_OUT_REQUIREMENTS.minimumRetailers}-${P2_HELD_OUT_REQUIREMENTS.maximumRetailers} retailer scopes; found ${heldOutRetailers.size}`);
  }
  if (realRedactedReceipts !== heldOut.length) reasons.push("every held-out receipt must be a real redacted receipt");
  if (receipts.length !== heldOut.length) reasons.push(`held-out runs are incomplete; scored ${receipts.length} of ${heldOut.length} receipts`);

  const corpusReady = reasons.length === 0;
  let gateStatus: HeldOutCorpusScore["gateStatus"] = "open";
  if (corpusReady) {
    if (aggregate.wrongPreselected > 0 || aggregate.unscorablePreselected > 0) {
      gateStatus = "fail";
      if (aggregate.wrongPreselected > 0) reasons.push(`${aggregate.wrongPreselected} automatic preselection(s) were wrong`);
      if (aggregate.unscorablePreselected > 0) reasons.push(`${aggregate.unscorablePreselected} automatic preselection(s) lack independently frozen ground truth`);
    } else {
      gateStatus = "pass";
    }
  }

  return {
    gateStatus,
    reasons,
    corpus: {
      heldOutReceipts: heldOut.length,
      retailers: heldOutRetailers.size,
      realRedactedReceipts,
      completeRuns: receipts.length,
    },
    aggregate: {
      ...aggregate,
      automaticPreselectionCoverage: aggregate.eligibleStockLines > 0 ? aggregate.preselectedCount / aggregate.eligibleStockLines : null,
      falsePreselectionRate: aggregate.preselectedCount > 0 ? aggregate.wrongPreselected / aggregate.preselectedCount : null,
      repeatAliasHitRate: aggregate.repeatAliasEligible > 0 ? aggregate.repeatAliasHits / aggregate.repeatAliasEligible : null,
      averageReviewDurationMs: receipts.length > 0 ? aggregate.reviewDurationMs / receipts.length : null,
    },
    receipts,
  };
}
