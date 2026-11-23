import type { Quantity } from "@groceries/domain";
import { normalizeProductAliasLabel, productPackageSignature } from "../products/productAliases.js";

export interface RecoveryDetectionEvidence {
  label?: string;
  brand?: string;
  barcode?: string;
  packQuantity?: Quantity;
}

export interface RecoveryMatchCandidate extends RecoveryDetectionEvidence {
  id: string;
}

export interface RecoveryMatchLine {
  id: string;
  rawText: string;
  packageQuantity?: Quantity;
}

export interface RecoveryLineSuggestion {
  lineId: string;
  score: number;
  reasons: Array<"barcode" | "label" | "brand" | "package_quantity">;
}

type ScoredLine = RecoveryLineSuggestion;

const minimumSuggestionScore = 0.55;
const minimumGlobalMargin = 0.12;

function tokens(value: string): string[] {
  return normalizeProductAliasLabel(value)
    .split(" ")
    .filter((token) => token.length >= 2);
}

function tokenCoverage(query: string, candidate: string): number {
  const queryTokens = new Set(tokens(query));
  if (queryTokens.size === 0) return 0;
  const candidateTokens = new Set(tokens(candidate));
  let matches = 0;
  for (const token of queryTokens) {
    if (candidateTokens.has(token)) matches += 1;
  }
  return matches / queryTokens.size;
}

function scoreLine(
  evidence: RecoveryDetectionEvidence,
  line: RecoveryMatchLine,
): ScoredLine {
  const reasons: ScoredLine["reasons"] = [];
  const normalizedLine = normalizeProductAliasLabel(line.rawText);
  let score = 0;

  if (evidence.barcode) {
    const barcode = evidence.barcode.replace(/\D/g, "");
    const lineDigits = line.rawText.replace(/\D/g, "");
    if (barcode.length >= 8 && lineDigits.includes(barcode)) {
      score += 0.7;
      reasons.push("barcode");
    }
  }

  if (evidence.label) {
    const normalizedLabel = normalizeProductAliasLabel(evidence.label);
    if (normalizedLabel && normalizedLine && (normalizedLine.includes(normalizedLabel) || normalizedLabel.includes(normalizedLine))) {
      score += 0.65;
      reasons.push("label");
    } else {
      const coverage = tokenCoverage(evidence.label, line.rawText);
      if (coverage > 0) {
        score += 0.55 * coverage;
        reasons.push("label");
      }
    }
  }

  if (evidence.brand && tokenCoverage(evidence.brand, line.rawText) === 1) {
    score += 0.2;
    reasons.push("brand");
  }

  const detectedPackage = productPackageSignature(evidence.packQuantity);
  const linePackage = productPackageSignature(line.packageQuantity);
  if (detectedPackage && detectedPackage === linePackage) {
    score += 0.2;
    reasons.push("package_quantity");
  }

  return {
    lineId: line.id,
    score: Math.min(1, Number(score.toFixed(4))),
    reasons,
  };
}

interface WeightedAssignment {
  columnsByRow: number[];
  totalScore: number;
}

/** Finds the highest-scoring one-to-one assignment, with a zero-score dummy column for every candidate. */
function maximumWeightAssignment(
  weights: number[][],
  excludedEdge?: { row: number; column: number },
): WeightedAssignment {
  const rowCount = weights.length;
  if (rowCount === 0) return { columnsByRow: [], totalScore: 0 };

  const columnCount = weights[0]?.length ?? 0;
  const rowPotentials = Array<number>(rowCount + 1).fill(0);
  const columnPotentials = Array<number>(columnCount + 1).fill(0);
  const rowForColumn = Array<number>(columnCount + 1).fill(0);
  const previousColumn = Array<number>(columnCount + 1).fill(0);

  for (let row = 1; row <= rowCount; row += 1) {
    rowForColumn[0] = row;
    let currentColumn = 0;
    const minimumReducedCosts = Array<number>(columnCount + 1).fill(Number.POSITIVE_INFINITY);
    const visitedColumns = Array<boolean>(columnCount + 1).fill(false);

    do {
      visitedColumns[currentColumn] = true;
      const currentRow = rowForColumn[currentColumn]!;
      let delta = Number.POSITIVE_INFINITY;
      let nextColumn = 0;

      for (let column = 1; column <= columnCount; column += 1) {
        if (visitedColumns[column]) continue;
        const isExcluded = excludedEdge?.row === currentRow - 1 && excludedEdge.column === column - 1;
        const weight = isExcluded ? 0 : weights[currentRow - 1]?.[column - 1] ?? 0;
        const reducedCost = 1 - weight - rowPotentials[currentRow]! - columnPotentials[column]!;
        if (reducedCost < minimumReducedCosts[column]!) {
          minimumReducedCosts[column] = reducedCost;
          previousColumn[column] = currentColumn;
        }
        if (minimumReducedCosts[column]! < delta) {
          delta = minimumReducedCosts[column]!;
          nextColumn = column;
        }
      }

      for (let column = 0; column <= columnCount; column += 1) {
        if (visitedColumns[column]) {
          const assignedRow = rowForColumn[column]!;
          rowPotentials[assignedRow] = rowPotentials[assignedRow]! + delta;
          columnPotentials[column] = columnPotentials[column]! - delta;
        } else {
          minimumReducedCosts[column] = minimumReducedCosts[column]! - delta;
        }
      }
      currentColumn = nextColumn;
    } while (rowForColumn[currentColumn] !== 0);

    do {
      const priorColumn = previousColumn[currentColumn]!;
      rowForColumn[currentColumn] = rowForColumn[priorColumn]!;
      currentColumn = priorColumn;
    } while (currentColumn !== 0);
  }

  const columnsByRow = Array<number>(rowCount).fill(-1);
  for (let column = 1; column <= columnCount; column += 1) {
    const row = rowForColumn[column]!;
    if (row > 0) columnsByRow[row - 1] = column - 1;
  }

  const totalScore = columnsByRow.reduce((total, column, row) => {
    if (column < 0) return total;
    const isExcluded = excludedEdge?.row === row && excludedEdge.column === column;
    return total + (isExcluded ? 0 : weights[row]?.[column] ?? 0);
  }, 0);
  return { columnsByRow, totalScore: Number(totalScore.toFixed(4)) };
}

/** Suggests globally consistent candidate-to-line links without allowing two detections to claim one line. */
export function suggestRecoveryReceiptLines(
  candidates: RecoveryMatchCandidate[],
  lines: RecoveryMatchLine[],
): Map<string, RecoveryLineSuggestion> {
  if (candidates.length === 0 || lines.length === 0) return new Map();

  const scoredLines = candidates.map((candidate) => lines.map((line) => scoreLine(candidate, line)));
  const weights = scoredLines.map((candidateScores) => [
    ...candidateScores.map(({ score }) => score >= minimumSuggestionScore ? score : 0),
    ...candidates.map(() => 0),
  ]);
  const bestAssignment = maximumWeightAssignment(weights);
  const suggestions = new Map<string, RecoveryLineSuggestion>();

  for (let row = 0; row < candidates.length; row += 1) {
    const column = bestAssignment.columnsByRow[row] ?? -1;
    if (column < 0 || column >= lines.length) continue;
    const selected = scoredLines[row]?.[column];
    if (!selected || selected.score < minimumSuggestionScore) continue;

    const alternative = maximumWeightAssignment(weights, { row, column });
    const globalMargin = Number((bestAssignment.totalScore - alternative.totalScore).toFixed(4));
    if (globalMargin < minimumGlobalMargin) continue;

    const candidate = candidates[row];
    if (!candidate) continue;
    suggestions.set(candidate.id, {
      lineId: selected.lineId,
      score: selected.score,
      reasons: selected.reasons,
    });
  }

  return suggestions;
}

export function suggestRecoveryReceiptLine(
  evidence: RecoveryDetectionEvidence,
  lines: RecoveryMatchLine[],
): RecoveryLineSuggestion | undefined {
  return suggestRecoveryReceiptLines([{ id: "single-candidate", ...evidence }], lines).get("single-candidate");
}
