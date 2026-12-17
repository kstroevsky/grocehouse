import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ReceiptDraft, ReceiptLineCandidate, ReceiptLineRole, SourceRegion } from "@groceries/domain";
import { provisionalProductId } from "../products/productAliases.js";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const visionScript = resolve(here, "vision_ocr.swift");

export const receiptOcrIdentity = {
  provider: "vision-macos",
  parserVersion: "p1-ordered-columns-v4",
} as const;

interface VisionObservation {
  text: string;
  confidence: number;
  alternatives: string[];
  totalRecovery?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface VisionResult {
  capturedAt?: string;
  observations: VisionObservation[];
}

interface ParsedCharge {
  minor?: number;
  confidence: number;
  incomplete: boolean;
}

interface ParsedLine {
  label: VisionObservation;
  rawText: string;
  role: ReceiptLineRole;
  charge: ParsedCharge;
  explicitCount?: number;
}

function middleY(observation: VisionObservation): number {
  return observation.y + observation.height / 2;
}

function normalizeOcrNumber(text: string): string {
  return text
    .toUpperCase()
    .replaceAll("I", "1")
    .replaceAll("O", "0")
    .replaceAll(" ", "")
    .replace(/[^0-9,+.\-*]/g, "");
}

function parseSingleMoney(text: string): ParsedCharge {
  const normalized = normalizeOcrNumber(text);
  if (/^[,.]\d{2}/.test(normalized)) {
    return { confidence: 0.25, incomplete: true };
  }
  const match = normalized.match(/(-?)(\d+)[,.](\d{2})/);
  if (!match) return { confidence: 0, incomplete: true };
  const value = Number(match[2]) * 100 + Number(match[3]);
  return { minor: match[1] === "-" ? -value : value, confidence: 0.95, incomplete: false };
}

function parseChargeGroup(observations: VisionObservation[]): ParsedCharge {
  const ordered = [...observations].sort((a, b) => a.x - b.x);
  const numeric = ordered
    .map((observation) => ({ observation, text: normalizeOcrNumber(observation.text) }))
    .filter(({ text }) => /\d/.test(text));
  if (numeric.length === 0) return { confidence: 0, incomplete: true };
  const firstNumeric = numeric[0];
  if (!firstNumeric) return { confidence: 0, incomplete: true };

  const secondNumeric = numeric[1];
  if (secondNumeric && /^-?\d+$/.test(firstNumeric.text)) {
    const euros = Number(firstNumeric.text);
    const centsMatch = secondNumeric.text.match(/(\d{2})(?!.*\d)/);
    if (centsMatch) {
      const cents = Number(centsMatch[1]);
      const sign = firstNumeric.text.startsWith("-") ? -1 : 1;
      return {
        minor: sign * (Math.abs(euros) * 100 + cents),
        confidence: Math.min(0.88, Math.min(...numeric.slice(0, 2).map(({ observation }) => observation.confidence)) + 0.25),
        incomplete: false,
      };
    }
  }

  const parsed = parseSingleMoney(firstNumeric.text);
  if (parsed.minor === undefined) return parsed;
  return {
    ...parsed,
    confidence: Math.min(parsed.confidence, firstNumeric.observation.confidence || parsed.confidence),
  };
}

function lineRole(rawText: string): ReceiptLineRole {
  if (/pfand/i.test(rawText)) return "deposit";
  if (/rabatt/i.test(rawText)) return "discount";
  if (/tasche|bag/i.test(rawText)) return "bag";
  return "stock";
}

function sourceRegion(observation: VisionObservation): SourceRegion {
  return {
    page: 0,
    x: observation.x,
    y: 1 - observation.y - observation.height,
    width: observation.width,
    height: observation.height,
  };
}

function packageQuantity(rawText: string): ReceiptLineCandidate["packageQuantity"] {
  const multipack = rawText.match(/(\d+)\s*[xX]\s*(\d+(?:[,.]\d+)?)\s*(ml|l|g|kg)\b/i);
  if (multipack) {
    const countText = multipack[1];
    const quantityText = multipack[2];
    const unitText = multipack[3];
    if (!countText || !quantityText || !unitText) return undefined;
    return {
      value: Number(countText) * Number(quantityText.replace(",", ".")),
      unit: unitText.toLowerCase() as "ml" | "l" | "g" | "kg",
    };
  }
  const single = rawText.match(/(\d+(?:[,.]\d+)?)\s*(ml|l|g|kg)\b/i);
  if (!single) return undefined;
  const quantityText = single[1];
  const unitText = single[2];
  if (!quantityText || !unitText) return undefined;
  return {
    value: Number(quantityText.replace(",", ".")),
    unit: unitText.toLowerCase() as "ml" | "l" | "g" | "kg",
  };
}

function parsedCaptureTime(value?: string): string {
  const match = value?.match(/^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return new Date().toISOString();
  return printedLocalTimeToIso(match.slice(1).map(Number)) ?? new Date().toISOString();
}

const berlinLocalDateTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

// Purchase times on the German pilot receipts are printed in local civil time.
// Round-trip both possible Berlin offsets to reject DST gaps and repeated hours.
function printedLocalTimeToIso(parts: number[]): string | undefined {
  const [year, month, day, hour, minute, second] = parts;
  if (year === undefined || month === undefined || day === undefined || hour === undefined
    || minute === undefined || second === undefined || year < 2000 || year > 2099
    || month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59) return undefined;

  const localMillis = Date.UTC(year, month - 1, day, hour, minute, second);
  const local = new Date(localMillis);
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1
    || local.getUTCDate() !== day) return undefined;

  const expected = [year, month, day, hour, minute, second];
  const candidates = [60, 120].map((offset) => new Date(localMillis - offset * 60_000))
    .filter((candidate) => {
      const observed = berlinLocalDateTime.formatToParts(candidate);
      return ["year", "month", "day", "hour", "minute", "second"].every((field, index) =>
        Number(observed.find((part) => part.type === field)?.value) === expected[index]);
    });
  return candidates.length === 1 ? candidates[0]?.toISOString() : undefined;
}

function printedPurchaseTime(observations: VisionObservation[]): string | undefined {
  const visible = observations.filter((observation) => !observation.totalRecovery && observation.confidence >= 0.5);
  const candidates = new Set<string>();
  let invalidPrintedTime = false;
  const excluded = /\b(?:g[üu]ltig|ablauf|mhd|haltbar|verfall|coupon|aktion\s+bis)\b/i;
  const datePattern = /(?<!\d)(?:(\d{1,2})[./](\d{1,2})[./](\d{2}|\d{4})|(20\d{2})-(\d{2})-(\d{2}))\s*(?:,|um)?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?!\d)/g;

  for (const observation of visible) {
    const sameRow = visible.filter((other) =>
      Math.abs(middleY(other) - middleY(observation)) <= Math.min(other.height, observation.height) * 0.65)
      .sort((left, right) => left.x - right.x);
    if (excluded.test(sameRow.map((part) => part.text).join(" "))) continue;
    const nextTime = sameRow.find((part) =>
      part !== observation && part.x >= observation.x + observation.width - 0.01
      && part.x - (observation.x + observation.width) <= 0.1
      && /^\d{1,2}:\d{2}(?::\d{2})?$/.test(part.text.trim()));
    const textOptions = [observation.text];
    if (nextTime) textOptions.push(`${observation.text} ${nextTime.text}`);

    for (const text of textOptions) {
      for (const match of text.matchAll(datePattern)) {
        const yearText = match[4] ?? match[3];
        if (!yearText) continue;
        const year = Number(yearText.length === 2 ? `20${yearText}` : yearText);
        const month = Number(match[5] ?? match[2]);
        const day = Number(match[6] ?? match[1]);
        const date = printedLocalTimeToIso([
          year, month, day, Number(match[7]), Number(match[8]), Number(match[9] ?? 0),
        ]);
        if (date) candidates.add(date);
        else invalidPrintedTime = true;
      }
    }
  }
  if (invalidPrintedTime || candidates.size > 1) {
    throw new Error("OCR purchase date is invalid or conflicting; manual date review is required");
  }
  return candidates.size === 1 ? [...candidates][0] : undefined;
}

function detectStore(observations: VisionObservation[]): string {
  const text = observations.map((observation) => observation.text).join("\n");
  if (/E-?CENTER\s+PL[ÄA]RRER/i.test(text) || (/center/i.test(text) && /pl[äa]rrer/i.test(text))) {
    return "E-CENTER PLÄRRER";
  }
  if (/Kauf\s*land/i.test(text) || /Kaufland/i.test(text)) return "Kaufland";
  const firstUseful = observations.find((observation) => observation.text.trim().length >= 4);
  return firstUseful?.text.trim() ?? "Unknown store";
}

function findReceiptTotalLabel(observations: VisionObservation[]): { observation: VisionObservation; exact: boolean } | undefined {
  const exact = observations.find((observation) => (
    [observation.text, ...observation.alternatives].some((candidate) => /\bsumme\b/i.test(candidate))
  ));
  if (exact) return { observation: exact, exact: true };

  const approximate = observations.find((observation) => {
    if (observation.x >= 0.52 || observation.confidence > 0.6) return false;
    const resemblesSumme = [observation.text, ...observation.alternatives]
      .some((candidate) => /^su(?:m|n)e$/i.test(candidate.trim()));
    if (!resemblesSumme) return false;

    const labelY = middleY(observation);
    return observations.some((candidate) => {
      const candidateY = middleY(candidate);
      return candidateY < labelY
        && candidateY > labelY - 0.1
        && /^(?:kartenzahlung|euro|rückgeld|bar)$/i.test(candidate.text.trim());
    });
  });
  return approximate ? { observation: approximate, exact: false } : undefined;
}

function extractMoneyBesideLabel(
  observations: VisionObservation[],
  labelPattern: RegExp,
): { minor: number; confidence: number } | null {
  const label = observations.find((observation) => labelPattern.test(observation.text.trim()));
  if (!label) return null;
  const labelY = middleY(label);
  const direct = observations
    .filter((observation) => (
      observation.x > 0.5
      && Math.abs(middleY(observation) - labelY) <= 0.015
      && /\d/.test(observation.text)
    ))
    .map((observation) => ({ observation, parsed: parseSingleMoney(observation.text) }))
    .filter(({ parsed }) => parsed.minor !== undefined && parsed.minor >= 0)
    .sort((a, b) => Math.abs(middleY(a.observation) - labelY) - Math.abs(middleY(b.observation) - labelY))[0];
  if (direct?.parsed.minor === undefined) return null;
  return { minor: direct.parsed.minor, confidence: direct.parsed.confidence };
}

function extractPrintedTotal(observations: VisionObservation[]): { minor: number; confidence: number } | null {
  const totalLabel = findReceiptTotalLabel(observations);
  if (!totalLabel) throw new Error("OCR could not locate the receipt total label");
  if (!totalLabel.exact) return null;
  const sum = totalLabel.observation;
  const sumY = middleY(sum);
  const nearby = observations.filter((observation) => (
    observation.x > sum.x + sum.width
    && middleY(observation) < sumY + 0.03
    && middleY(observation) > sumY - 0.07
    && /\d/.test(observation.text)
  ));
  const nearest = [...nearby]
    .sort((a, b) => Math.abs(middleY(a) - sumY) - Math.abs(middleY(b) - sumY))[0];
  const nearestY = nearest ? middleY(nearest) : null;
  const nearestRow = nearestY === null
    ? []
    : nearby.filter((observation) => Math.abs(middleY(observation) - nearestY) <= 0.01);
  const recoveredDirect = nearestRow
    .filter((observation) => observation.totalRecovery)
    .map((observation) => ({ observation, parsed: parseSingleMoney(observation.text) }))
    .filter(({ parsed }) => parsed.minor !== undefined && parsed.minor > 0)
    .sort((a, b) => Math.abs(middleY(a.observation) - sumY) - Math.abs(middleY(b.observation) - sumY))[0];
  if (recoveredDirect?.parsed.minor !== undefined) {
    return { minor: recoveredDirect.parsed.minor, confidence: recoveredDirect.parsed.confidence };
  }
  const nearestDirect = nearestRow
    .map((observation) => ({ observation, parsed: parseSingleMoney(observation.text) }))
    .filter(({ parsed }) => parsed.minor !== undefined && parsed.minor > 0)
    .sort((a, b) => Math.abs(middleY(a.observation) - sumY) - Math.abs(middleY(b.observation) - sumY))[0];
  const nearestDirectDistance = nearestDirect
    ? Math.abs(middleY(nearestDirect.observation) - sumY)
    : Number.POSITIVE_INFINITY;
  if (
    nearestDirect?.parsed.minor !== undefined
    && (nearestDirectDistance <= Math.max(0.01, sum.height * 0.5) || nearestRow.length === 1)
  ) {
    return { minor: nearestDirect.parsed.minor, confidence: nearestDirect.parsed.confidence };
  }

  const prominent = nearby.filter((observation) => observation.height >= sum.height);
  const totalCandidates = prominent.length > 0 ? prominent : nearestRow;
  const prominentDirect = prominent
    .map((observation) => ({ observation, parsed: parseSingleMoney(observation.text) }))
    .filter(({ parsed }) => parsed.minor !== undefined && parsed.minor > 0)
    .sort((a, b) => Math.abs(middleY(a.observation) - sumY) - Math.abs(middleY(b.observation) - sumY))[0];
  if (prominentDirect?.parsed.minor !== undefined) {
    return { minor: prominentDirect.parsed.minor, confidence: prominentDirect.parsed.confidence };
  }

  const digits = [...totalCandidates]
    .sort((a, b) => b.y - a.y || a.x - b.x)
    .map((observation) => normalizeOcrNumber(observation.text))
    .filter((fragment) => /^\d+$/.test(fragment) || (/^[,.]/.test(fragment) && /\d/.test(fragment)))
    .map((fragment) => fragment.replace(/\D/g, ""))
    .filter(Boolean)
    .join("");
  if (digits.length >= 3 && digits.length <= 6) {
    return { minor: Number(digits), confidence: 0.35 };
  }

  const cashTender = extractMoneyBesideLabel(observations, /^euro$/i);
  const change = extractMoneyBesideLabel(observations, /^r(?:ü|ue)ckgeld$/i);
  if (cashTender && change && cashTender.minor > change.minor) {
    return {
      minor: cashTender.minor - change.minor,
      confidence: Math.min(cashTender.confidence, change.confidence, 0.7),
    };
  }
  return null;
}

function multiplierBetween(
  observations: VisionObservation[],
  current: VisionObservation,
  next: VisionObservation | undefined,
): number | undefined {
  const currentY = middleY(current);
  const nextY = next ? middleY(next) : -Infinity;
  const multiplier = observations.find((observation) => {
    const y = middleY(observation);
    return y < currentY && y > nextY && observation.x < 0.55 && /^\s*\d+\s*[*xX]\s*/.test(observation.text);
  });
  const match = multiplier?.text.match(/(\d+)\s*[*xX]/);
  return match ? Number(match[1]) : undefined;
}

function splitRowCount(
  observations: VisionObservation[],
  current: VisionObservation,
  next: VisionObservation | undefined,
  chargeGroup: VisionObservation[],
): number | undefined {
  const currentY = middleY(current);
  const nextY = next ? middleY(next) : -Infinity;
  const hasMultiplyMarker = observations.some((observation) => {
    const y = middleY(observation);
    return y < currentY && y > nextY && observation.x < 0.62 && /^\s*[xX]\s*$/.test(observation.text);
  });
  if (!hasMultiplyMarker) return undefined;
  const first = [...chargeGroup].sort((a, b) => a.x - b.x)[0];
  const normalized = first ? normalizeOcrNumber(first.text) : "";
  if (!/^\d+$/.test(normalized)) return undefined;
  const count = Number(normalized);
  return count > 1 && count < 100 ? count : undefined;
}

function parseReceiptLines(observations: VisionObservation[], printedTotalMinor: number | null): ParsedLine[] {
  const totalLabel = findReceiptTotalLabel(observations);
  if (!totalLabel) throw new Error("OCR could not locate the receipt total label");
  const sum = totalLabel.observation;
  const sumY = middleY(sum);
  const sumRight = sum.x + sum.width;
  const totalAmount = observations
    .filter((observation) => (
      observation.x > sumRight
      && middleY(observation) < sumY + 0.03
      && middleY(observation) > sumY - 0.07
      && /\d/.test(observation.text)
      && !/^\s*\d+\s*[*xX]\s*/.test(observation.text)
    ))
    .sort((a, b) => Math.abs(middleY(a) - sumY) - Math.abs(middleY(b) - sumY))[0];
  const columnSplitX = totalAmount ? (sumRight + totalAmount.x) / 2 : 0.52;
  const headers = observations.filter((observation) => (
    middleY(observation) > sumY
    && (/^EUR$/i.test(observation.text.trim()) || /Preis\s+EUR/i.test(observation.text))
  ));
  const topY = Math.min(...headers.map(middleY), 0.86) + 0.006;
  const body = observations.filter((observation) => middleY(observation) > sumY + 0.005 && middleY(observation) < topY);

  const labels = body
    .filter((observation) => (
      observation.x < columnSplitX
      && /[A-Za-zÄÖÜäöü]/.test(observation.text)
      && !/^(Sie sparen|Preis\s+EUR|EUR$|Posten|\d+\s*[*xX])/i.test(observation.text.trim())
    ))
    .sort((a, b) => middleY(b) - middleY(a));

  const logicalLabels: VisionObservation[] = [];
  for (const label of labels) {
    const previous = logicalLabels.at(-1);
    if (previous && /^Preis\s*\/\s*Rabatt$/i.test(label.text.trim()) && /^App$/i.test(previous.text.trim())) {
      previous.text = `${previous.text} ${label.text}`;
      previous.confidence = Math.min(previous.confidence, label.confidence);
      continue;
    }
    logicalLabels.push({ ...label });
  }

  const right = body
    .filter((observation) => observation.x >= columnSplitX && /\d/.test(observation.text))
    .sort((a, b) => middleY(b) - middleY(a));
  const chargeGroups: VisionObservation[][] = [];
  for (const observation of right) {
    const last = chargeGroups.at(-1);
    const lastY = last ? last.reduce((sumValue, item) => sumValue + middleY(item), 0) / last.length : undefined;
    if (last && lastY !== undefined && Math.abs(lastY - middleY(observation)) <= 0.0075) {
      last.push(observation);
    } else {
      chargeGroups.push([observation]);
    }
  }

  if (chargeGroups.length < logicalLabels.length) {
    throw new Error(`OCR found ${logicalLabels.length} receipt labels but only ${chargeGroups.length} charge rows`);
  }

  const lines: ParsedLine[] = logicalLabels.map((label, index) => {
    const rawText = label.text.trim();
    const role = lineRole(rawText);
    const chargeGroup = chargeGroups[index];
    if (!chargeGroup) throw new Error(`OCR has no charge row for ${rawText}`);
    const charge = parseChargeGroup(chargeGroup);
    if (charge.minor !== undefined && role === "discount" && charge.minor > 0) charge.minor *= -1;
    const inlineCount = rawText.match(/[: ](\d+)\s*$/)?.[1];
    const explicitCount = inlineCount
      ? Number(inlineCount)
      : multiplierBetween(body, label, logicalLabels[index + 1])
        ?? splitRowCount(body, label, logicalLabels[index + 1], chargeGroup);
    return { label, rawText, role, charge, explicitCount };
  });

  const missing = lines.filter((line) => line.charge.minor === undefined);
  if (missing.length === 1 && printedTotalMinor !== null) {
    const known = lines.reduce((sumValue, line) => sumValue + (line.charge.minor ?? 0), 0);
    const residual = printedTotalMinor - known;
    const missingLine = missing[0];
    if (missingLine && Math.abs(residual) <= 10_000) {
      missingLine.charge = { minor: residual, confidence: 0.3, incomplete: true };
    }
  }
  return lines;
}

export function buildReceiptDraftFromVisionResult(result: VisionResult, draftId: string): ReceiptDraft {
  const printedTotal = extractPrintedTotal(result.observations);
  const parsedLines = parseReceiptLines(
    result.observations.filter((observation) => !observation.totalRecovery),
    printedTotal?.minor ?? null,
  );
  const storeName = detectStore(result.observations);

  const lines: ReceiptLineCandidate[] = parsedLines.map((line, sequence) => {
    if (line.charge.minor === undefined) throw new Error(`OCR could not determine the amount for ${line.rawText}`);
    const confidence = Math.min(
      line.charge.incomplete ? 0.35 : 0.98,
      Math.max(0.3, line.label.confidence),
      Math.max(0.3, line.charge.confidence),
    );
    const productId = line.role === "stock" ? provisionalProductId(storeName, line.rawText) : undefined;
    const amount = { minor: line.charge.minor, currency: "EUR" as const };
    return {
      id: `line-${sequence + 1}`,
      sequence: sequence + 1,
      rawText: line.rawText,
      role: line.role,
      paidAmount: amount,
      acquisitionQuantity: line.role === "stock" ? { value: line.explicitCount ?? 1, unit: "piece" } : undefined,
      packageQuantity: line.role === "stock" ? packageQuantity(line.rawText) : undefined,
      explicitCount: line.explicitCount,
      productId,
      priceBasis: line.role === "stock" ? { kind: "line", paid: amount } : undefined,
      confidence,
      sourceRegion: sourceRegion(line.label),
    };
  });

  const computed = lines.reduce((sumValue, line) => sumValue + line.paidAmount.minor, 0);
  if (printedTotal && computed !== printedTotal.minor) {
    throw new Error(`OCR lines total ${computed} cents but printed total is ${printedTotal.minor} cents`);
  }

  return {
    id: draftId,
    storeName,
    purchasedAt: printedPurchaseTime(result.observations) ?? parsedCaptureTime(result.capturedAt),
    currency: "EUR",
    printedTotal: printedTotal ? { minor: printedTotal.minor, currency: "EUR" } : null,
    parser: { provider: receiptOcrIdentity.provider, version: receiptOcrIdentity.parserVersion },
    lines,
  };
}

export async function extractReceiptFromImage(image: Buffer, draftId: string): Promise<ReceiptDraft> {
  if (process.platform !== "darwin") {
    throw new Error("The current pilot OCR provider requires the macOS backend");
  }
  const directory = await mkdtemp(join(tmpdir(), "groceries-receipt-ocr-"));
  const imagePath = join(directory, "receipt-image");
  try {
    await writeFile(imagePath, image);
    const { stdout } = await execFileAsync("swift", [visionScript, imagePath], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30_000,
    });
    return buildReceiptDraftFromVisionResult(JSON.parse(stdout) as VisionResult, draftId);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
