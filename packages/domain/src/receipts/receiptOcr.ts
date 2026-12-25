import type { ReceiptDraft, ReceiptLineCandidate, ReceiptLineRole, SourceRegion } from "../shared/model.js";
import { provisionalProductId } from "../products/productIdentity.js";

export interface NormalizedReceiptOcrObservation {
  text: string;
  alternatives?: string[];
  confidence?: number;
  totalRecovery?: boolean;
  // Derived locally during column reconstruction, never accepted on the wire.
  pieceContinuation?: boolean;
  basketDiscount?: boolean;
  unitColumn?: { count: number; unitMinor: number; priceY: number };
  weighed?: { grams: number; paidMinor: number; priceY: number };
  printedStockCount?: number;
  page?: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NormalizedReceiptOcrResult {
  provider: string;
  coordinateSystem: "normalized-bottom-left";
  capturedAt?: string;
  observations: NormalizedReceiptOcrObservation[];
}

export const RECEIPT_OCR_PARSER_VERSION = "p1-ordered-columns-v5";

interface ParsedCharge {
  minor?: number;
  confidence?: number;
  incomplete: boolean;
}

interface ParsedLine {
  label: NormalizedReceiptOcrObservation;
  rawText: string;
  role: ReceiptLineRole;
  charge: ParsedCharge;
  priceBox?: NormalizedReceiptOcrObservation;
  explicitCount?: number;
  grams?: number;
  countConfidence?: number;
}

function middleY(observation: NormalizedReceiptOcrObservation): number {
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
    return { incomplete: true };
  }
  const match = normalized.match(/(-?)(\d+)[,.](\d{2})/);
  if (!match) return { incomplete: true };
  const value = Number(match[2]) * 100 + Number(match[3]);
  return { minor: match[1] === "-" ? -value : value, incomplete: false };
}

function parseChargeGroup(observations: NormalizedReceiptOcrObservation[]): ParsedCharge {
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
      const observedConfidences = numeric.slice(0, 2)
        .map(({ observation }) => observation.confidence)
        .filter((confidence): confidence is number => confidence !== undefined);
      return {
        minor: sign * (Math.abs(euros) * 100 + cents),
        confidence: observedConfidences.length > 0 ? Math.min(...observedConfidences) : undefined,
        incomplete: false,
      };
    }
  }

  const parsed = parseSingleMoney(firstNumeric.text);
  if (parsed.minor === undefined) return parsed;
  return {
    ...parsed,
    confidence: firstNumeric.observation.confidence,
  };
}

function lineRole(rawText: string): ReceiptLineRole {
  if (/pfand/i.test(rawText)) return "deposit";
  if (/rabatt/i.test(rawText)) return "discount";
  if (/tasche|bag/i.test(rawText)) return "bag";
  return "stock";
}

type DepositEvidence = Pick<ReceiptLineCandidate, "role" | "rawText" | "paidAmount" | "acquisitionQuantity">;

// Corroboration is a reason to stop for review, never a product assignment.
export function isSuspectedReceiptDeposit(line: DepositEvidence, lines: readonly DepositEvidence[]): boolean {
  if (line.role !== "stock" || !/^pf.*artikel$/iu.test(line.rawText.replace(/\s+/g, ""))) return false;
  const count = line.acquisitionQuantity?.value ?? 1;
  return lines.some((other) => other.role === "deposit" && other.paidAmount.minor > 0
    && other.paidAmount.minor * count === line.paidAmount.minor);
}

function sourceRegion(observation: NormalizedReceiptOcrObservation): SourceRegion {
  return {
    page: observation.page ?? 0,
    x: observation.x,
    y: 1 - observation.y - observation.height,
    width: observation.width,
    height: observation.height,
  };
}

function packageEvidence(rawText: string): ReceiptLineCandidate["packageQuantity"] {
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

// Keep even malformed package evidence in the weight-conflict check above
// the draft layer. Never publish a trailing fragment such as "0G" in "850G0G".
function packageQuantity(rawText: string): ReceiptLineCandidate["packageQuantity"] {
  if (/\d(?:ml|kg|l|g)\d/i.test(rawText)) return;
  const pack = packageEvidence(rawText);
  return pack && Number.isFinite(pack.value) && pack.value > 0 ? pack : undefined;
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

function printedPurchaseTime(observations: NormalizedReceiptOcrObservation[]): string | undefined {
  const visible = observations.filter((observation) => (
    !observation.totalRecovery && (observation.confidence === undefined || observation.confidence >= 0.5)
  ));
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

function detectStore(observations: NormalizedReceiptOcrObservation[]): string {
  const text = observations.map((observation) => observation.text).join("\n");
  if (/E-?CENTER\s+PL[ÄA]RRER/i.test(text) || (/center/i.test(text) && /pl[äa]rrer/i.test(text))) {
    return "E-CENTER PLÄRRER";
  }
  if (/Kauf\s*land/i.test(text) || /Kaufland/i.test(text)) return "Kaufland";
  const firstUseful = observations.find((observation) => observation.text.trim().length >= 4);
  return firstUseful?.text.trim() ?? "Unknown store";
}

function findReceiptTotalLabel(observations: NormalizedReceiptOcrObservation[]): { observation: NormalizedReceiptOcrObservation; exact: boolean } | undefined {
  const exact = observations.find((observation) => (
    [observation.text, ...(observation.alternatives ?? [])].some((candidate) => /\bsumme\b/i.test(candidate))
  ));
  if (exact) return { observation: exact, exact: true };

  const approximate = observations.find((observation) => {
    if (observation.x >= 0.52 || (observation.confidence !== undefined && observation.confidence > 0.6)) return false;
    const resemblesSumme = [observation.text, ...(observation.alternatives ?? [])]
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
  observations: NormalizedReceiptOcrObservation[],
  labelPattern: RegExp,
): { minor: number; confidence?: number } | null {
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

function extractPrintedTotal(observations: NormalizedReceiptOcrObservation[], separateBody = false): { minor: number; confidence?: number } | null {
  const totalLabel = findReceiptTotalLabel(observations);
  if (!totalLabel) throw new Error("OCR could not locate the receipt total label");
  if (!totalLabel.exact) return null;
  const sum = totalLabel.observation;
  const sumY = middleY(sum);
  const nearby = observations.filter((observation) => (
    observation.x > sum.x + sum.width
    && middleY(observation) < sumY + (separateBody && !observation.totalRecovery ? 0.005 : 0.03)
    && middleY(observation) > sumY - 0.07
    && /\d/.test(observation.text)
  ));
  const nearest = [...nearby]
    .sort((a, b) => Math.abs(middleY(a) - sumY) - Math.abs(middleY(b) - sumY))[0];
  const nearestY = nearest ? middleY(nearest) : null;
  const nearestRow = nearestY === null
    ? []
    : nearby.filter((observation) => Math.abs(middleY(observation) - nearestY) <= 0.01);
  if (separateBody) {
    // Diagnostic rows need one observed amount beside the total label.
    // Never use a tender/change calculation to validate a proposed layout.
    const direct = nearestRow[0];
    if (!direct || nearestRow.length !== 1 || !/^\d+[,.] *\d{2}$/.test(direct.text.trim())
      || Math.abs(middleY(direct) - sumY) > sum.height * 0.65) return null;
    const { minor } = parseSingleMoney(direct.text);
    return minor === undefined ? null : { minor, confidence: direct.confidence };
  }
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
    const observedConfidences = [cashTender.confidence, change.confidence]
      .filter((confidence): confidence is number => confidence !== undefined);
    return {
      minor: cashTender.minor - change.minor,
      confidence: observedConfidences.length > 0 ? Math.min(...observedConfidences, 0.7) : undefined,
    };
  }
  return null;
}

function parseMultiplier(observation: NormalizedReceiptOcrObservation): { count: number; totalMinor: number } | null {
  const match = observation.text.trim().match(/^(\d+)\s*[*xX#]\s*(\d+)[,.](\d{2})(?:\s|$)/);
  if (!match) return null;
  const count = Number(match[1]);
  const unitMinor = Number(match[2]) * 100 + Number(match[3]);
  const totalMinor = count * unitMinor;
  return count > 1 && count < 100 && Number.isSafeInteger(totalMinor)
    ? { count, totalMinor }
    : null;
}

function splitRowCount(
  observations: NormalizedReceiptOcrObservation[],
  current: NormalizedReceiptOcrObservation,
  next: NormalizedReceiptOcrObservation | undefined,
  chargeGroup: NormalizedReceiptOcrObservation[],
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

// On counted receipts the package volume is part of the name. A printed
// deposit value is also checked against its own tagged charge below.
export function isCountedReceiptLabel(text: string): boolean {
  return /^[^,.]*\d+[,.]\d{2}L\. DS$/i.test(text) || /^EV-Pfand \d+[,.]\d{2} EUR$/i.test(text);
}

function parseReceiptLines(observations: NormalizedReceiptOcrObservation[], priceColumn?: number): ParsedLine[] {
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
  const columnSplitX = priceColumn ?? (totalAmount ? (sumRight + totalAmount.x) / 2 : 0.52);
  const headers = observations.filter((observation) => (
    middleY(observation) > sumY
    && (/^EUR$/i.test(observation.text.trim()) || /Preis\s+EUR/i.test(observation.text))
  ));
  const topY = Math.min(...headers.map(middleY), 0.86) + 0.006;
  const body = observations.filter((observation) => middleY(observation) > sumY + 0.005 && middleY(observation) < topY);

  if (priceColumn !== undefined) {
    if (observations.some(o => (o.pieceContinuation || o.weighed) && !body.includes(o))) throw new Error("Quantity calculation outside purchase rows");
    for (const observation of body) {
      if (observation.x >= priceColumn || observation.weighed) continue;
      const text = observation.text.trim();
      if (sum.printedStockCount && isCountedReceiptLabel(text)) continue;
      if (/^\d+\s*[*xX#]/.test(text)) {
        if (!/^\d+\s*[*xX#]\s*\d+[.,]\d{2}$/.test(text) || !parseMultiplier(observation)) {
          throw new Error("Unverified unit calculation in price column");
        }
      } else if (/^[-+]?\d+(?:\s*[AB])?$/i.test(text)
        || (/\d+[.,]\d{2}/.test(text) && !/^[^,.]*\d+[,.]\d{2}(?:ml|kg|l|g|\.)$/i.test(text))) {
        throw new Error("Unassigned numeric evidence in price column");
      }
    }
  }
  const labels = body
    .filter((observation) => (
      !observation.weighed && observation.x < columnSplitX
      && /[A-Za-zÄÖÜäöü]/.test(observation.text)
      && !/^(Sie sparen|Preis\s+EUR|EUR$|Posten|\d+\s*[*xX])/i.test(observation.text.trim())
    ))
    .sort((a, b) => middleY(b) - middleY(a));

  const logicalLabels: NormalizedReceiptOcrObservation[] = [];
  for (const label of labels) {
    const previous = logicalLabels.at(-1);
    const [left, right] = previous && previous.x <= label.x ? [previous, label] : [label, previous];
    const horizontalGap = right ? right.x - (left.x + left.width) : Infinity;
    const samePrintedRow = previous && right
      && (previous.page ?? 0) === (label.page ?? 0)
      && Math.abs(middleY(previous) - middleY(label)) <= 0.0075
      && right.x >= left.x + left.width * 0.6
      && horizontalGap >= -Math.min(left.height, right.height) / 2
      && horizontalGap <= 0.02;
    if (previous && right && samePrintedRow) {
      const bottom = Math.min(left.y, right.y);
      const top = Math.max(left.y + left.height, right.y + right.height);
      const rightEdge = Math.max(left.x + left.width, right.x + right.width);
      const confidence = left.confidence === undefined || right.confidence === undefined
        ? undefined
        : Math.min(left.confidence, right.confidence);
      Object.assign(previous, {
        text: `${left.text.trim()} ${right.text.trim()}`,
        x: left.x,
        y: bottom,
        width: rightEdge - left.x,
        height: top - bottom,
        confidence,
      });
      continue;
    }
    logicalLabels.push({ ...label });
  }

  const right = body
    .filter((observation) => observation.x >= columnSplitX && /\d/.test(observation.text))
    .sort((a, b) => middleY(b) - middleY(a));
  const chargeGroups: NormalizedReceiptOcrObservation[][] = [];
  for (const observation of right) {
    const last = chargeGroups.at(-1);
    const lastY = last ? last.reduce((sumValue, item) => sumValue + middleY(item), 0) / last.length : undefined;
    if (last && lastY !== undefined && Math.abs(lastY - middleY(observation)) <= 0.0075) {
      last.push(observation);
    } else {
      chargeGroups.push([observation]);
    }
  }

  // The printed total can be fragmented into a trailing numeric group just
  // below the last product. Discard only that independently located group.
  if (priceColumn === undefined && chargeGroups.length > logicalLabels.length && totalAmount && logicalLabels.length > 0) {
    const lastGroup = chargeGroups.at(-1);
    const lastLabel = logicalLabels.at(-1);
    if (lastGroup && lastLabel && lastGroup.includes(totalAmount)
      && lastGroup.reduce((sumValue, item) => sumValue + middleY(item), 0) / lastGroup.length < middleY(lastLabel)) {
      chargeGroups.pop();
    }
  }

  if (chargeGroups.length !== logicalLabels.length) {
    throw new Error(`OCR found ${logicalLabels.length} receipt labels and ${chargeGroups.length} charge rows`);
  }

  const lines: ParsedLine[] = logicalLabels.map((label, index) => {
    const rawText = label.text.trim();
    const role = priceColumn !== undefined && label.basketDiscount ? "discount" : lineRole(rawText);
    const chargeGroup = chargeGroups[index];
    if (!chargeGroup) throw new Error(`OCR has no charge row for ${rawText}`);
    if (chargeGroup.some((observation) => (observation.page ?? 0) !== (label.page ?? 0))) {
      throw new Error(`OCR cannot pair a charge from another page with ${rawText}`);
    }
    if (priceColumn !== undefined) {
      const amount = chargeGroup[0]!;
      const chargeText = amount.text.trim();
      // Keep adjacent rows separate. A stray number is not a second half
      // of a price in the Android column path.
      const countedDeposit = sum.printedStockCount && role === "deposit"
        && /^EV-Pfand \d+[,.]\d{2} EUR$/i.test(rawText) && /^\d+[,.]\d{2}\*A$/i.test(chargeText)
        && parseSingleMoney(rawText.slice("EV-Pfand ".length)).minor === parseSingleMoney(chargeText).minor;
      if (sum.printedStockCount && !(countedDeposit || (role === "stock" && /^\d+[,.]\d{2} [AB]$/i.test(chargeText)))) {
        throw new Error("Unverified charge on counted receipt");
      }
      if (chargeGroup.length !== 1 || label.x + label.width > amount.x
        || Math.abs(middleY(label) - middleY(amount)) > Math.max(label.height, amount.height) * 1.5
        || (!countedDeposit && !/^-?\d+[,.]\d{2}(?: [AB][W#]?| \d|\*\d)?$/i.test(chargeText))
        || (/\*\d$/.test(chargeText) && role !== "deposit")) {
        throw new Error("Ambiguous price column evidence");
      }
    }
    const numericCharges = chargeGroup.filter((observation) => /\d/.test(normalizeOcrNumber(observation.text)));
    if (numericCharges.length > 1 && parseSingleMoney(numericCharges[0]!.text).minor !== undefined) {
      throw new Error(`OCR found competing numeric observations for ${rawText}`);
    }
    const charge = parseChargeGroup(chargeGroup);
    if (label.basketDiscount && (charge.minor === undefined || charge.minor >= 0)) {
      throw new Error("Unverified basket reduction");
    }
    if (charge.minor !== undefined && role === "discount" && charge.minor > 0) charge.minor *= -1;
    const inlineCount = rawText.match(/[: ](\d+)\s*$/)?.[1];
    const units = priceColumn !== undefined ? label.unitColumn : undefined;
    if (units && (role !== "stock" || !Number.isSafeInteger(units.count) || units.count <= 0
      || !Number.isSafeInteger(units.unitMinor) || units.unitMinor <= 0
      || units.priceY !== chargeGroup[0]!.y || units.count * units.unitMinor !== charge.minor)) {
      throw new Error("Conflicting unit and paid price columns");
    }
    const explicitCount = priceColumn !== undefined ? units?.count : inlineCount
      ? Number(inlineCount)
      : splitRowCount(body, label, logicalLabels[index + 1], chargeGroup);
    return { label, rawText, role, charge, explicitCount, priceBox: chargeGroup.length === 1 ? chargeGroup[0] : undefined };
  });

  // OCR often prints an N * unit-price continuation above or below the item
  // name. Associate it with a nearby charge only when the arithmetic agrees.
  if (sum.printedStockCount && lines.filter(l => l.role === "stock").length !== sum.printedStockCount) {
    throw new Error("Printed item count does not reconcile");
  }
  const rowAnchors = [...logicalLabels];
  const matchedCounts = new Map<number, { count: number; confidence?: number }>();
  const uncertainCounts = new Map<number, { count: number }>();
  for (const observation of body) {
    const multiplier = parseMultiplier(observation);
    const weight = observation.weighed;
    if (priceColumn !== undefined && (observation.pieceContinuation || weight)) {
      const below = lines.findIndex(line => middleY(line.label) <= middleY(observation));
      const index = (below < 0 ? lines.length : below) - 1;
      const line = lines[index];
      const next = lines[index + 1];
      const expected = weight?.paidMinor ?? multiplier?.totalMinor;
      if (!line || line.role !== "stock" || matchedCounts.has(index) || line.grams !== undefined
        || observation.x < line.label.x || observation.x + observation.width >= priceColumn
        || middleY(line.label) - middleY(observation) < line.label.height / 2
        || middleY(line.label) - middleY(observation) > line.label.height * 1.5
        || (next && middleY(observation) - middleY(next.label) < next.label.height / 2)
        || !line.priceBox || Math.abs(middleY(line.label) - middleY(line.priceBox)) > line.label.height / 2
        || !expected || line.charge.minor !== expected) {
        throw new Error("Unverified quantity continuation");
      }
      if (weight) {
        if (line.priceBox.y !== weight.priceY || packageEvidence(line.rawText)) {
          throw new Error("Conflicting weight or paid row");
        }
        line.grams = weight.grams;
      } else {
        matchedCounts.set(index, { count: multiplier!.count, confidence: observation.confidence });
      }
      continue;
    }
    if (!multiplier) continue;
    const candidates = lines.flatMap((line, index) => (
      line.charge.minor === multiplier.totalMinor
      && Math.abs(middleY(line.label) - middleY(observation)) <= 0.024
        ? [index]
        : []
    ));
    if (candidates.length === 1) {
      const index = candidates[0]!;
      // A verified multiplier printed beneath a label can carry that
      // item's paid price on its own row. Never cross the next label.
      const label = logicalLabels[index]!;
      const next = logicalLabels[index + 1];
      if (priceColumn !== undefined && observation.x < label.x + label.width
        && middleY(observation) < middleY(label) - label.height / 2
        && (!next || middleY(observation) > middleY(next))) {
        rowAnchors[index] = observation;
      }
      const existing = matchedCounts.get(index);
      if (priceColumn !== undefined && existing) throw new Error("Repeated multiplier in column preview");
      if (existing && existing.count !== multiplier.count) {
        uncertainCounts.set(index, { count: multiplier.count });
      } else {
        matchedCounts.set(index, { count: multiplier.count, confidence: observation.confidence });
      }
      continue;
    }
    if (priceColumn !== undefined) throw new Error("Unverified multiplier in column preview");
    // An OCR error in the unit price can still leave the count legible. Keep
    // the local positional interpretation, but require a human review.
    const index = lines.findIndex((line, position) => (
      middleY(observation) < middleY(line.label)
      && middleY(observation) > (lines[position + 1] ? middleY(lines[position + 1]!.label) : -Infinity)
    ));
    if (index < 0) throw new Error(`OCR could not associate multiplier ${observation.text}`);
    uncertainCounts.set(index, { count: multiplier.count });
  }
  // Estimate local displacement because perspective changes along a long receipt.
  // An equal count alone cannot justify pairing a charge to the wrong row.
  if (priceColumn !== undefined) {
    const offsets = rowAnchors.map((label, index) => middleY(chargeGroups[index]![0]!) - middleY(label));
    for (const [index, label] of rowAnchors.entries()) {
      const start = Math.max(0, Math.min(index - 2, offsets.length - 5));
      const local = offsets.slice(start, start + 5).sort((a, b) => a - b);
      const offset = local[Math.floor(local.length / 2)]!;
      const expected = middleY(label) + offset;
      const distance = Math.abs(middleY(chargeGroups[index]![0]!) - expected);
      for (const neighbour of [index - 1, index + 1]) {
        const adjacent = chargeGroups[neighbour]?.[0];
        if (adjacent && Math.abs(middleY(adjacent) - expected) <= distance) {
          throw new Error("Competing rows in price column");
        }
      }
    }
  }

  for (const [index, line] of lines.entries()) {
    const matched = matchedCounts.get(index);
    if (matched && line.grams !== undefined) throw new Error("Conflicting count and weight");
    if (priceColumn !== undefined && !matched && / \d$/.test(chargeGroups[index]![0]!.text.trim())) {
      throw new Error("Unverified numeric price suffix");
    }
    const uncertain = uncertainCounts.get(index);
    if (matched) {
      if (line.explicitCount !== undefined && line.explicitCount !== matched.count) {
        line.countConfidence = 0.2;
      } else {
        line.countConfidence = uncertain ? 0.2 : matched.confidence;
      }
      line.explicitCount = matched.count;
    } else if (uncertain) {
      line.explicitCount = uncertain.count;
      line.countConfidence = 0.2;
    }
  }

  return lines;
}

export function buildReceiptDraftFromOcrResult(
  result: NormalizedReceiptOcrResult,
  draftId: string,
  confirmedPurchasedAt?: string,
): ReceiptDraft {
  return buildOcrDraft(result, draftId, confirmedPurchasedAt);
}

export const ANDROID_TILTED_REVIEW_VERSION = "android-tilted-review-v9";
export const ANDROID_ROLE_REVIEW_VERSION = "android-role-review-v8";

export const ANDROID_COLUMN_REVIEW_VERSION = "android-column-review-v7";

export function allowsReceiptRoleReview(version: string): boolean {
  return version === ANDROID_ROLE_REVIEW_VERSION || version === ANDROID_TILTED_REVIEW_VERSION;
}

export function buildAndroidColumnReview(
  result: NormalizedReceiptOcrResult, priceColumn: number, draftId: string, purchasedAt: string,
  columnStoreName?: string,
): ReceiptDraft {
  if (result.provider !== "android-mlkit-latin" || !(priceColumn > 0 && priceColumn < 1)) {
    throw new Error("Invalid Android price column");
  }
  return buildOcrDraft(result, draftId, purchasedAt, priceColumn, columnStoreName);
}

function buildOcrDraft(
  result: NormalizedReceiptOcrResult, draftId: string, confirmedPurchasedAt?: string, priceColumn?: number,
  columnStoreName?: string,
): ReceiptDraft {
  if (result.coordinateSystem !== "normalized-bottom-left") {
    throw new Error(`Unsupported receipt OCR coordinate system: ${String(result.coordinateSystem)}`);
  }
  const columnReview = priceColumn !== undefined;
  const printedTotal = extractPrintedTotal(result.observations, columnReview);
  if (columnReview && !printedTotal) throw new Error("Column review requires a printed total");
  const parsedLines = parseReceiptLines(result.observations.filter((observation) => !observation.totalRecovery), priceColumn);
  const storeName = columnStoreName ?? detectStore(result.observations);

  const lines: ReceiptLineCandidate[] = parsedLines.map((line, sequence) => {
    if (line.charge.minor === undefined) throw new Error(`OCR could not determine the amount for ${line.rawText}`);
    const observedConfidences = [line.label.confidence, line.charge.confidence, line.countConfidence]
      .filter((value): value is number => value !== undefined);
    const confidence = observedConfidences.length > 0 ? Math.min(...observedConfidences) : undefined;
    const productId = line.role === "stock" ? provisionalProductId(storeName, line.rawText) : undefined;
    const amount = { minor: line.charge.minor, currency: "EUR" as const };
    const mass = line.grams ? { value: line.grams / 1000, unit: "kg" as const } : undefined;
    return {
      id: `line-${sequence + 1}`,
      sequence: sequence + 1,
      rawText: line.rawText,
      role: line.role,
      paidAmount: amount,
      acquisitionQuantity: mass ?? (line.role === "stock" && (!columnReview || line.explicitCount !== undefined)
        ? { value: line.explicitCount ?? 1, unit: "piece" } : undefined),
      packageQuantity: line.role === "stock" ? packageQuantity(line.rawText) : undefined,
      explicitCount: line.explicitCount,
      productId,
      priceBasis: mass ? { kind: "mass", paid: amount, quantity: mass }
        : line.role === "stock" ? { kind: "line", paid: amount } : undefined,
      confidence: columnReview ? Math.min(confidence ?? 0, 0.2) : confidence,
      sourceRegion: {
        ...sourceRegion(line.label),
        ...(result.provider === "android-mlkit-latin" && line.priceBox
          ? { price: sourceRegion(line.priceBox) } : {}),
      },
    };
  });

  const computed = lines.reduce((sumValue, line) => sumValue + line.paidAmount.minor, 0);
  // On tilted Android scans the total can align with the last label.
  // Never subtract a suspected total or invent a replacement price.
  const last = lines.at(-1);
  if (result.provider === "android-mlkit-latin" && !printedTotal && last
    && last.paidAmount.minor > 0 && computed === 2 * last.paidAmount.minor) {
    const footer = findReceiptTotalLabel(result.observations);
    const repeated = footer && result.observations.filter((o) =>
      o.x > footer.observation.x + footer.observation.width
      && Math.abs(middleY(o) - middleY(footer.observation)) <= 0.03
      && /^\d+[,.] *\d{2}$/.test(o.text.trim())
      && parseSingleMoney(o.text).minor === last.paidAmount.minor);
    if (repeated && repeated.length >= 2) throw new Error("Possible printed total in the final item row");
  }
  if (printedTotal && computed !== printedTotal.minor) {
    throw new Error(`OCR lines total ${computed} cents but printed total is ${printedTotal.minor} cents`);
  }

  return {
    id: draftId,
    storeName,
    purchasedAt: confirmedPurchasedAt ?? printedPurchaseTime(result.observations) ?? parsedCaptureTime(result.capturedAt),
    currency: "EUR",
    printedTotal: printedTotal ? { minor: printedTotal.minor, currency: "EUR" } : null,
    parser: {
      provider: result.provider,
      version: columnReview ? ANDROID_COLUMN_REVIEW_VERSION : result.provider === "android-mlkit-latin" ? "android-ordered-columns-v6" : RECEIPT_OCR_PARSER_VERSION,
    },
    lines,
  };
}

// Diagnostic results deliberately have no draft, product IDs or approval state.
export function previewReceiptPriceColumn(result: NormalizedReceiptOcrResult, priceColumn: number) {
  if (!(priceColumn > 0 && priceColumn < 1)) throw new Error("Invalid receipt price column");
  const printedTotal = extractPrintedTotal(result.observations, true);
  if (!printedTotal) throw new Error("Column preview requires a printed total");
  const lines = parseReceiptLines(result.observations.filter(o => !o.totalRecovery), priceColumn).map((line, index) => {
    if (line.charge.minor === undefined) throw new Error("Missing price in column preview");
    return {
      sequence: index + 1,
      rawText: line.rawText,
      role: line.role,
      paidAmount: { minor: line.charge.minor, currency: "EUR" as const },
      acquisitionQuantity: line.grams ? { value: line.grams / 1000, unit: "kg" as const }
        : line.role === "stock" && line.explicitCount !== undefined
        ? { value: line.explicitCount, unit: "piece" as const } : undefined,
    };
  });
  if (lines.reduce((sum, line) => sum + line.paidAmount.minor, 0) !== printedTotal.minor) {
    throw new Error("Column preview does not reconcile");
  }
  return { lines, printedTotal };
}
