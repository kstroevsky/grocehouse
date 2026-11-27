import type { Quantity, ReceiptLineRole } from "@groceries/domain";
import type {
  CorpusSplit,
  ReceiptCorpusEntry,
  ReceiptCorpusManifest,
  ReceiptExtractionGroundTruth,
  ReceiptExtractionGroundTruthLine,
} from "./held-out.js";
import { validateReceiptCorpusManifest } from "./held-out.js";

export type ExtractionCorpusSplit = Extract<CorpusSplit, "development" | "heldout">;

export interface ExtractionRouteIdentity {
  routeId: string;
  provider: string;
  parserVersion: string;
  model?: string;
  promptVersion?: string;
}

export interface ReceiptExtractionLineRun {
  groundTruthLineId: string | null;
  rawText: string;
  role: ReceiptLineRole;
  paidAmountMinor: number;
  acquisitionQuantity?: Quantity;
  packageQuantity?: Quantity;
  explicitCount?: number;
}

export interface ReceiptExtractionRun {
  receiptId: string;
  extractionRunStartedAt: string;
  route: ExtractionRouteIdentity;
  state: "completed" | "failed";
  elapsedMs: number;
  reviewDurationMs: number | null;
  manualCorrections: number | null;
  printedTotalMinor: number | null;
  lines: ReceiptExtractionLineRun[];
  errorText?: string;
  cost?: {
    amount: number;
    currency: string;
  };
}

export interface ReceiptExtractionScore {
  receiptId: string;
  state: ReceiptExtractionRun["state"];
  annotatedLines: number;
  matchedLines: number;
  unmatchedLines: number;
  spuriousLines: number;
  exactText: number;
  exactRole: number;
  exactPaidAmount: number;
  acquisitionQuantityExpected: number;
  exactAcquisitionQuantity: number;
  packageQuantityExpected: number;
  exactPackageQuantity: number;
  explicitCountExpected: number;
  exactExplicitCount: number;
  exactPrintedTotal: boolean;
  reconciledToPrintedTotal: boolean;
  lineOrderPreserved: boolean;
  elapsedMs: number;
  reviewDurationMs: number | null;
  manualCorrections: number | null;
}

export interface ExtractionRouteScore {
  route: ExtractionRouteIdentity;
  eligibleReceipts: number;
  recordedRuns: number;
  completedRuns: number;
  failedRuns: number;
  annotatedLines: number;
  matchedLines: number;
  monetaryLineRecall: number | null;
  unmatchedLines: number;
  spuriousLines: number;
  exactText: number;
  exactTextRate: number | null;
  exactRole: number;
  exactRoleRate: number | null;
  exactPaidAmount: number;
  exactPaidAmountRate: number | null;
  acquisitionQuantityExpected: number;
  exactAcquisitionQuantity: number;
  exactAcquisitionQuantityRate: number | null;
  packageQuantityExpected: number;
  exactPackageQuantity: number;
  exactPackageQuantityRate: number | null;
  explicitCountExpected: number;
  exactExplicitCount: number;
  exactExplicitCountRate: number | null;
  exactPrintedTotals: number;
  printedTotalAccuracy: number | null;
  reconciledReceipts: number;
  reconciliationRate: number | null;
  lineOrderPreservedReceipts: number;
  lineOrderPreservedRate: number | null;
  elapsedMs: number;
  averageElapsedMs: number | null;
  reviewDurationMs: number | null;
  averageReviewDurationMs: number | null;
  manualCorrections: number | null;
  costs: Record<string, number>;
  receipts: ReceiptExtractionScore[];
}

export interface ReceiptExtractionCorpusScore {
  split: ExtractionCorpusSplit;
  eligibleReceipts: number;
  routes: ExtractionRouteScore[];
}

const receiptLineRoles = new Set<ReceiptLineRole>([
  "stock",
  "discount",
  "deposit",
  "bag",
  "tax",
  "tender",
  "total",
  "other",
]);
const quantityUnits = new Set<Quantity["unit"]>(["piece", "g", "kg", "ml", "l"]);
const additiveRoles = new Set<ReceiptLineRole>(["stock", "discount", "deposit", "bag"]);

function assertIsoDate(value: string, label: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`${label} must be an ISO date`);
  return timestamp;
}

function assertNonEmpty(value: string, label: string): void {
  if (!value.trim()) throw new Error(`${label} must not be empty`);
}

function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a non-negative finite number`);
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`);
}

function assertMoneyMinor(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) throw new Error(`${label} must be a safe integer number of minor currency units`);
}

function assertQuantity(value: Quantity | undefined, label: string): void {
  if (!value) return;
  if (!Number.isFinite(value.value) || value.value <= 0) throw new Error(`${label}.value must be positive and finite`);
  if (!quantityUnits.has(value.unit)) throw new Error(`${label}.unit is unsupported`);
}

function assertOptionalCount(value: number | undefined, label: string): void {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be positive and finite`);
}

function validateGroundTruth(receipt: ReceiptCorpusEntry, truth: ReceiptExtractionGroundTruth): void {
  if (truth.printedTotalMinor !== null) assertMoneyMinor(truth.printedTotalMinor, `${receipt.receiptId}: printedTotalMinor`);

  const lineIds = new Set<string>();
  for (const line of truth.lines) {
    assertNonEmpty(line.lineId, `${receipt.receiptId}: extraction lineId`);
    if (lineIds.has(line.lineId)) throw new Error(`${receipt.receiptId}: extraction ground-truth line IDs must not contain duplicates`);
    lineIds.add(line.lineId);
    assertNonEmpty(line.rawText, `${receipt.receiptId}/${line.lineId}: rawText`);
    if (!receiptLineRoles.has(line.role as ReceiptLineRole)) throw new Error(`${receipt.receiptId}/${line.lineId}: unsupported role`);
    assertMoneyMinor(line.paidAmountMinor, `${receipt.receiptId}/${line.lineId}: paidAmountMinor`);
    assertQuantity(line.acquisitionQuantity, `${receipt.receiptId}/${line.lineId}: acquisitionQuantity`);
    assertQuantity(line.packageQuantity, `${receipt.receiptId}/${line.lineId}: packageQuantity`);
    assertOptionalCount(line.explicitCount, `${receipt.receiptId}/${line.lineId}: explicitCount`);
  }
}

function validateRoute(route: ExtractionRouteIdentity, label: string): void {
  assertNonEmpty(route.routeId, `${label}: routeId`);
  assertNonEmpty(route.provider, `${label}: provider`);
  assertNonEmpty(route.parserVersion, `${label}: parserVersion`);
  if (route.model !== undefined) assertNonEmpty(route.model, `${label}: model`);
  if (route.promptVersion !== undefined) assertNonEmpty(route.promptVersion, `${label}: promptVersion`);
}

function validateRun(receipt: ReceiptCorpusEntry, truth: ReceiptExtractionGroundTruth, run: ReceiptExtractionRun): void {
  const frozenAt = assertIsoDate(receipt.frozenAt, `${receipt.receiptId}: frozenAt`);
  const startedAt = assertIsoDate(run.extractionRunStartedAt, `${receipt.receiptId}: extractionRunStartedAt`);
  if (startedAt < frozenAt) throw new Error(`${receipt.receiptId}: extraction run started before extraction ground truth was frozen`);

  validateRoute(run.route, receipt.receiptId);
  assertNonNegativeFinite(run.elapsedMs, `${receipt.receiptId}: elapsedMs`);
  if ((run.reviewDurationMs === null) !== (run.manualCorrections === null)) {
    throw new Error(`${receipt.receiptId}: reviewDurationMs and manualCorrections must both be measured or both be null`);
  }
  if (run.reviewDurationMs !== null && run.manualCorrections !== null) {
    assertNonNegativeFinite(run.reviewDurationMs, `${receipt.receiptId}: reviewDurationMs`);
    assertNonNegativeInteger(run.manualCorrections, `${receipt.receiptId}: manualCorrections`);
  }
  if (run.printedTotalMinor !== null) assertMoneyMinor(run.printedTotalMinor, `${receipt.receiptId}: run printedTotalMinor`);
  if (run.state === "failed") assertNonEmpty(run.errorText ?? "", `${receipt.receiptId}: failed run errorText`);

  if (run.cost) {
    assertNonNegativeFinite(run.cost.amount, `${receipt.receiptId}: cost.amount`);
    assertNonEmpty(run.cost.currency, `${receipt.receiptId}: cost.currency`);
  }

  const truthIds = new Set(truth.lines.map((line) => line.lineId));
  const alignedIds = new Set<string>();
  for (const [index, line] of run.lines.entries()) {
    assertNonEmpty(line.rawText, `${receipt.receiptId}: run line ${index} rawText`);
    if (!receiptLineRoles.has(line.role)) throw new Error(`${receipt.receiptId}: run line ${index} has unsupported role`);
    assertMoneyMinor(line.paidAmountMinor, `${receipt.receiptId}: run line ${index} paidAmountMinor`);
    assertQuantity(line.acquisitionQuantity, `${receipt.receiptId}: run line ${index} acquisitionQuantity`);
    assertQuantity(line.packageQuantity, `${receipt.receiptId}: run line ${index} packageQuantity`);
    assertOptionalCount(line.explicitCount, `${receipt.receiptId}: run line ${index} explicitCount`);

    if (line.groundTruthLineId === null) continue;
    if (!truthIds.has(line.groundTruthLineId)) {
      throw new Error(`${receipt.receiptId}: run line ${index} references unknown ground-truth line ${line.groundTruthLineId}`);
    }
    if (alignedIds.has(line.groundTruthLineId)) {
      throw new Error(`${receipt.receiptId}: run aligns ground-truth line ${line.groundTruthLineId} more than once`);
    }
    alignedIds.add(line.groundTruthLineId);
  }
}

function sameQuantity(left: Quantity | undefined, right: Quantity | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.value === right.value && left.unit === right.unit;
}

function scoreReceipt(
  receipt: ReceiptCorpusEntry,
  truth: ReceiptExtractionGroundTruth,
  run: ReceiptExtractionRun,
): ReceiptExtractionScore {
  validateRun(receipt, truth, run);
  const truthById = new Map(truth.lines.map((line) => [line.lineId, line]));
  const scoredLines = run.state === "completed" ? run.lines : [];
  const matched = scoredLines.filter((line) => line.groundTruthLineId !== null);
  const matchedTruth = new Set(matched.map((line) => line.groundTruthLineId as string));
  const truthOrder = new Map(truth.lines.map((line, index) => [line.lineId, index]));
  const alignedOrder = matched.map((line) => truthOrder.get(line.groundTruthLineId as string) as number);
  const lineOrderPreserved = run.state === "completed"
    && matched.length > 0
    && alignedOrder.every((position, index) => index === 0 || position > alignedOrder[index - 1]!);

  const score: ReceiptExtractionScore = {
    receiptId: receipt.receiptId,
    state: run.state,
    annotatedLines: truth.lines.length,
    matchedLines: matched.length,
    unmatchedLines: truth.lines.length - matchedTruth.size,
    spuriousLines: scoredLines.length - matched.length,
    exactText: 0,
    exactRole: 0,
    exactPaidAmount: 0,
    acquisitionQuantityExpected: 0,
    exactAcquisitionQuantity: 0,
    packageQuantityExpected: 0,
    exactPackageQuantity: 0,
    explicitCountExpected: 0,
    exactExplicitCount: 0,
    exactPrintedTotal: truth.printedTotalMinor !== null && run.printedTotalMinor === truth.printedTotalMinor,
    reconciledToPrintedTotal: false,
    lineOrderPreserved,
    elapsedMs: run.elapsedMs,
    reviewDurationMs: run.reviewDurationMs,
    manualCorrections: run.manualCorrections,
  };

  for (const line of matched) {
    const expected = truthById.get(line.groundTruthLineId as string) as ReceiptExtractionGroundTruthLine;
    if (line.rawText === expected.rawText) score.exactText += 1;
    if (line.role === expected.role) score.exactRole += 1;
    if (line.paidAmountMinor === expected.paidAmountMinor) score.exactPaidAmount += 1;
    if (expected.acquisitionQuantity !== undefined) {
      score.acquisitionQuantityExpected += 1;
      if (sameQuantity(line.acquisitionQuantity, expected.acquisitionQuantity)) score.exactAcquisitionQuantity += 1;
    }
    if (expected.packageQuantity !== undefined) {
      score.packageQuantityExpected += 1;
      if (sameQuantity(line.packageQuantity, expected.packageQuantity)) score.exactPackageQuantity += 1;
    }
    if (expected.explicitCount !== undefined) {
      score.explicitCountExpected += 1;
      if (line.explicitCount === expected.explicitCount) score.exactExplicitCount += 1;
    }
  }

  if (run.state === "completed" && run.printedTotalMinor !== null) {
    const additiveSum = run.lines
      .filter((line) => additiveRoles.has(line.role))
      .reduce((sum, line) => sum + line.paidAmountMinor, 0);
    score.reconciledToPrintedTotal = additiveSum === run.printedTotalMinor;
  }

  return score;
}

function routeKey(route: ExtractionRouteIdentity): string {
  return JSON.stringify([route.routeId, route.provider, route.parserVersion, route.model ?? null, route.promptVersion ?? null]);
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

export function scoreReceiptExtractionCorpus(
  manifest: ReceiptCorpusManifest,
  runs: ReceiptExtractionRun[],
  split: ExtractionCorpusSplit,
): ReceiptExtractionCorpusScore {
  validateReceiptCorpusManifest(manifest);
  const receipts = manifest.receipts.filter((receipt) => receipt.split === split);
  const receiptById = new Map(receipts.map((receipt) => [receipt.receiptId, receipt]));
  for (const receipt of receipts) {
    if (!receipt.extractionGroundTruth) throw new Error(`${receipt.receiptId}: ${split} receipt is missing extractionGroundTruth`);
    validateGroundTruth(receipt, receipt.extractionGroundTruth);
  }

  const uniqueRuns = new Set<string>();
  const routeIdentityById = new Map<string, string>();
  const grouped = new Map<string, { route: ExtractionRouteIdentity; runs: ReceiptExtractionRun[] }>();
  for (const run of runs) {
    const receipt = receiptById.get(run.receiptId);
    if (!receipt) {
      const other = manifest.receipts.find((candidate) => candidate.receiptId === run.receiptId);
      if (other) continue;
      throw new Error(`extraction run references unknown receipt ${run.receiptId}`);
    }
    const truth = receipt.extractionGroundTruth as ReceiptExtractionGroundTruth;
    validateRun(receipt, truth, run);
    const runKey = `${run.receiptId}\u0000${run.route.routeId}`;
    if (uniqueRuns.has(runKey)) throw new Error(`${run.receiptId}: duplicate extraction run for route ${run.route.routeId}`);
    uniqueRuns.add(runKey);

    const key = routeKey(run.route);
    const existingRouteIdentity = routeIdentityById.get(run.route.routeId);
    if (existingRouteIdentity !== undefined && existingRouteIdentity !== key) {
      throw new Error(`extraction route ${run.route.routeId} changes provider/model/prompt/parser identity across runs`);
    }
    routeIdentityById.set(run.route.routeId, key);
    const group = grouped.get(key) ?? { route: run.route, runs: [] };
    group.runs.push(run);
    grouped.set(key, group);
  }

  const routes = [...grouped.values()].map(({ route, runs: routeRuns }): ExtractionRouteScore => {
    const receiptScores = routeRuns.map((run) => {
      const receipt = receiptById.get(run.receiptId) as ReceiptCorpusEntry;
      return scoreReceipt(receipt, receipt.extractionGroundTruth as ReceiptExtractionGroundTruth, run);
    });
    const annotatedLines = receiptScores.reduce((sum, score) => sum + score.annotatedLines, 0);
    const matchedLines = receiptScores.reduce((sum, score) => sum + score.matchedLines, 0);
    const elapsedMs = receiptScores.reduce((sum, score) => sum + score.elapsedMs, 0);
    const reviewedReceipts = receiptScores.filter(
      (score): score is ReceiptExtractionScore & { reviewDurationMs: number; manualCorrections: number } =>
        score.reviewDurationMs !== null && score.manualCorrections !== null,
    );
    const reviewDurationMs = reviewedReceipts.length > 0
      ? reviewedReceipts.reduce((sum, score) => sum + score.reviewDurationMs, 0)
      : null;
    const manualCorrections = reviewedReceipts.length > 0
      ? reviewedReceipts.reduce((sum, score) => sum + score.manualCorrections, 0)
      : null;
    const costs: Record<string, number> = {};
    for (const run of routeRuns) {
      if (!run.cost) continue;
      costs[run.cost.currency] = (costs[run.cost.currency] ?? 0) + run.cost.amount;
    }

    const exactText = receiptScores.reduce((sum, score) => sum + score.exactText, 0);
    const exactRole = receiptScores.reduce((sum, score) => sum + score.exactRole, 0);
    const exactPaidAmount = receiptScores.reduce((sum, score) => sum + score.exactPaidAmount, 0);
    const acquisitionQuantityExpected = receiptScores.reduce((sum, score) => sum + score.acquisitionQuantityExpected, 0);
    const exactAcquisitionQuantity = receiptScores.reduce((sum, score) => sum + score.exactAcquisitionQuantity, 0);
    const packageQuantityExpected = receiptScores.reduce((sum, score) => sum + score.packageQuantityExpected, 0);
    const exactPackageQuantity = receiptScores.reduce((sum, score) => sum + score.exactPackageQuantity, 0);
    const explicitCountExpected = receiptScores.reduce((sum, score) => sum + score.explicitCountExpected, 0);
    const exactExplicitCount = receiptScores.reduce((sum, score) => sum + score.exactExplicitCount, 0);
    const printedTotalComparable = routeRuns.filter((run) => {
      const truth = receiptById.get(run.receiptId)?.extractionGroundTruth;
      return truth?.printedTotalMinor !== null;
    }).length;

    return {
      route,
      eligibleReceipts: receipts.length,
      recordedRuns: routeRuns.length,
      completedRuns: receiptScores.filter((score) => score.state === "completed").length,
      failedRuns: receiptScores.filter((score) => score.state === "failed").length,
      annotatedLines,
      matchedLines,
      monetaryLineRecall: ratio(matchedLines, annotatedLines),
      unmatchedLines: receiptScores.reduce((sum, score) => sum + score.unmatchedLines, 0),
      spuriousLines: receiptScores.reduce((sum, score) => sum + score.spuriousLines, 0),
      exactText,
      exactTextRate: ratio(exactText, matchedLines),
      exactRole,
      exactRoleRate: ratio(exactRole, matchedLines),
      exactPaidAmount,
      exactPaidAmountRate: ratio(exactPaidAmount, matchedLines),
      acquisitionQuantityExpected,
      exactAcquisitionQuantity,
      exactAcquisitionQuantityRate: ratio(exactAcquisitionQuantity, acquisitionQuantityExpected),
      packageQuantityExpected,
      exactPackageQuantity,
      exactPackageQuantityRate: ratio(exactPackageQuantity, packageQuantityExpected),
      explicitCountExpected,
      exactExplicitCount,
      exactExplicitCountRate: ratio(exactExplicitCount, explicitCountExpected),
      exactPrintedTotals: receiptScores.filter((score) => score.exactPrintedTotal).length,
      printedTotalAccuracy: ratio(receiptScores.filter((score) => score.exactPrintedTotal).length, printedTotalComparable),
      reconciledReceipts: receiptScores.filter((score) => score.reconciledToPrintedTotal).length,
      reconciliationRate: ratio(receiptScores.filter((score) => score.reconciledToPrintedTotal).length, routeRuns.length),
      lineOrderPreservedReceipts: receiptScores.filter((score) => score.lineOrderPreserved).length,
      lineOrderPreservedRate: ratio(receiptScores.filter((score) => score.lineOrderPreserved).length, routeRuns.length),
      elapsedMs,
      averageElapsedMs: ratio(elapsedMs, routeRuns.length),
      reviewDurationMs,
      averageReviewDurationMs: reviewDurationMs === null ? null : ratio(reviewDurationMs, reviewedReceipts.length),
      manualCorrections,
      costs,
      receipts: receiptScores,
    };
  });

  return {
    split,
    eligibleReceipts: receipts.length,
    routes: routes.sort((left, right) => left.route.routeId.localeCompare(right.route.routeId)),
  };
}
