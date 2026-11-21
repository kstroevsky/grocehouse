import type { Quantity } from "@groceries/domain";
import { normalizeProductAliasLabel, productPackageSignature } from "./productAliases.js";

export interface RecoveryDetectionEvidence {
  label?: string;
  brand?: string;
  barcode?: string;
  packQuantity?: Quantity;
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

interface ScoredLine extends RecoveryLineSuggestion {
  sequence: number;
}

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
  sequence: number,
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
    sequence,
  };
}

export function suggestRecoveryReceiptLine(
  evidence: RecoveryDetectionEvidence,
  lines: RecoveryMatchLine[],
): RecoveryLineSuggestion | undefined {
  if (lines.length === 0) return undefined;
  const ranked = lines
    .map((line, sequence) => scoreLine(evidence, line, sequence))
    .sort((left, right) => right.score - left.score || left.sequence - right.sequence);
  const best = ranked[0];
  if (!best || best.score < 0.55) return undefined;
  const runnerUp = ranked[1];
  if (runnerUp && best.score - runnerUp.score < 0.12) return undefined;
  return { lineId: best.lineId, score: best.score, reasons: best.reasons };
}
