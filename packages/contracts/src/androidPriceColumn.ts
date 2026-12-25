import { isCountedReceiptLabel } from "@groceries/domain";
import { isKilogramCalculation, readKilogramRows } from "./androidKilograms.js";
import { internationalEuroColumn } from "./androidEuroTables.js";
import { euroTableLayout, countedEuroColumn, requiresCountedEuroColumn, euroTotalColumn, requiresTotalLayout, taggedEuroColumn } from "./androidReceiptTotal.js";
import { hasSplitPieceCount, prepareSplitPieces } from "./androidSplitPieces.js";
import { alignCardFooter } from "./androidCardFooter.js";
import { normalizeNativeReceiptOcr, type NativeReceiptOcrResult } from "./receiptOcr.js";

type NativeReceiptOcrLine = NativeReceiptOcrResult["lines"][number];
type NativeReceiptOcrElement = NativeReceiptOcrLine["elements"][number];

function group(parts: NativeReceiptOcrElement[], text: string): NativeReceiptOcrLine {
  const boxes = parts.map((part) => {
    if (!part.bounds) throw new Error("Missing element geometry");
    return part.bounds;
  });
  return {
    id: parts[0]!.id, text, elements: [], corners: null, confidence: null,
    bounds: {
      left: Math.min(...boxes.map((b) => b.left)), top: Math.min(...boxes.map((b) => b.top)),
      right: Math.max(...boxes.map((b) => b.right)), bottom: Math.max(...boxes.map((b) => b.bottom)),
    },
  };
}

// A trailing "5 * 0,79" is a unit calculation, not the item's charge.
function splitContinuation(line: NativeReceiptOcrLine): NativeReceiptOcrLine[] {
  const parts = line.elements;
  if (parts.length < 4 || parts.map((p) => p.text).join(" ") !== line.text) return [line];
  const tail = parts.slice(-3);
  const formula = tail.map((p) => p.text).join(" ");
  if (!/^\d+ [*xX] \d+[,.]\d{2}$/.test(formula)) return [line];
  const label = parts.slice(0, -3);
  return [group(label, label.map((p) => p.text).join(" ")), group(tail, formula)];
}

// Some receipts print unit price × count in separate boxes. Use only a
// unique count on the same baseline. The parser must corroborate the
// resulting calculation with a separate charge.
function joinCounts(lines: NativeReceiptOcrLine[], edge: number) {
  const consumed = new Set<NativeReceiptOcrElement>();
  const groups: NativeReceiptOcrLine[] = [];
  for (const line of lines) {
    if (!line.bounds || line.bounds.right >= edge) continue;
    const standalone = /^[xX]$/.test(line.text);
    const parts = line.elements;
    if (!standalone && !(parts.length >= 4 && parts.map((p) => p.text).join(" ") === line.text
      && /^\d+[,.]\d{2} € [xX]$/.test(parts.slice(-3).map((p) => p.text).join(" ")))) continue;
    const marker = standalone ? line : parts[parts.length - 1]!;
    if (!marker.bounds) throw new Error("Missing multiplication marker geometry");
    const box = marker.bounds;
    const aligned = lines.filter(({ bounds: b }) => b && b.right < edge &&
      Math.abs(b.top + b.bottom - box.top - box.bottom) < Math.min(b.bottom - b.top, box.bottom - box.top));
    const counts = aligned.filter((p) => p.bounds!.left > box.right && /^\d{1,2}$/.test(p.text));
    const units = standalone
      ? aligned.filter((p) => p.bounds!.right < box.left && /^\d+[,.]\d{2}$/.test(p.text))
      : [parts[parts.length - 3]!];
    const unit = units[0];
    const count = counts[0];
    if (!unit || !count || Number(count.text) < 2 || units.length !== 1 || counts.length !== 1 || consumed.has(count)) {
      throw new Error("Ambiguous unit calculation");
    }
    if (standalone) {
      if (consumed.has(unit)) throw new Error("Repeated unit price");
      consumed.add(unit);
    } else {
      const label = parts.slice(0, -3);
      groups.push(group(label, label.map((p) => p.text).join(" ")));
    }
    consumed.add(line);
    consumed.add(count);
    groups.push(group([unit, marker, count], `${count.text} * ${unit.text}`));
  }
  return [...lines.filter((line) => !consumed.has(line)), ...groups];
}

// Tax breakdowns and terminal text can resemble prices. Only separate
// the footer after a unique cash tender and change independently reconcile.
function cashFooter(lines: NativeReceiptOcrLine[], sum: NativeReceiptOcrLine, height: number) {
  const box = sum.bounds!;
  const center = (b: NonNullable<NativeReceiptOcrLine["bounds"]>) => (b.top + b.bottom) / 2;
  const nearby = lines.filter((l) => l.bounds && center(l.bounds) >= center(box)
    && center(l.bounds) < center(box) + 4 * height);
  const marker = (pattern: RegExp) => {
    const matches = nearby.filter((l) => pattern.test(l.text.trim()) && Math.abs(l.bounds!.left - box.left) < height);
    return matches.length === 1 ? matches[0]!.bounds : null;
  };
  const tender = marker(/^euro$/i);
  const change = marker(/^rückgeld$/i);
  if (!tender || !change || center(tender) <= center(box) || center(change) <= center(tender)) return;
  const read = (label: typeof box) => {
    const matches = lines.filter((l) => l.bounds && l.bounds.left > box.right
      && Math.abs(center(l.bounds) - center(label)) < height / 2 && /\d/.test(l.text));
    const match = matches[0];
    if (matches.length !== 1 || !match || !/^\d{1,5}[,.]\d{2}$/.test(match.text.trim())) return;
    return { minor: Number(match.text.trim().replace(/[,.]/, "")), y: center(match.bounds!) };
  };
  const amount = read(box), paid = read(tender), returned = read(change);
  if (!amount || !paid || !returned || amount.minor <= 0 || paid.minor - returned.minor !== amount.minor
    || amount.y >= paid.y || paid.y >= returned.y) return;
  const tax = lines.find(({ text, bounds }) => /^steuer(?:\s*%)?$/i.test(text.trim()) && bounds
    && bounds.top >= change.bottom && bounds.top <= change.bottom + 2 * height);
  return tax?.bounds?.top;
}

// Don't let the ordinary line splitter treat the last unit price as a paid charge.
export function isPieceContinuation(line: { text: string }) {
  return /^\d+\s+Stk\s+[xX](?:\s|$)/i.test(line.text.trim());
}

// A printed piece calculation occupies a separate line below the label.
// Preserve its box and keep its unit price out of the paid-price column.
function prepareColumnAmounts(lines: NativeReceiptOcrLine[], header: NativeReceiptOcrLine, sum: NativeReceiptOcrLine, edge: number) {
  const formulas: NativeReceiptOcrLine[] = [];
  const derived = lines.map((line) => {
    const box = line.bounds;
    if (!box || box.top <= header.bounds!.bottom || box.bottom >= sum.bounds!.top) {
      if (isPieceContinuation(line)) throw new Error("Piece calculation outside purchase rows");
      return line;
    }
    const piece = line.text.match(/^([2-9]|[1-9]\d) Stk [xX] (\d{1,5}[,.] ?\d{2})$/);
    const charge = /^\d{1,5}[,.] \d{2} [AB]$/.test(line.text);
    if (!piece && !charge) {
      if (isPieceContinuation(line)) throw new Error("Incomplete piece calculation");
      return line;
    }
    if (piece ? box.right >= edge : box.left < edge) throw new Error("Unclear piece price column");
    const parts = line.elements;
    if (parts.map(p => p.text).join(" ") !== line.text || parts.some((p, index) => {
      const b = p.bounds;
      const previous = parts[index - 1]?.bounds;
      return !b || b.left < box.left || b.right > box.right || b.top < box.top || b.bottom > box.bottom
        || (previous && (previous.right > b.left || previous.bottom <= b.top || previous.top >= b.bottom));
    })) throw new Error("Unverified piece calculation geometry");
    if (parts.map(p => p.text).some(text => /\s/.test(text))
      || Math.max(...parts.map(p => p.bounds!.top)) >= Math.min(...parts.map(p => p.bounds!.bottom))) {
      throw new Error("Piece calculation tokens must share a row");
    }
    const decimal = parts.findIndex(p => /[,.]$/.test(p.text));
    if (decimal >= 0) {
      const left = parts[decimal]!.bounds!;
      const right = parts[decimal + 1]?.bounds;
      if (!right || right.left - left.right > (left.bottom - left.top) / 2) throw new Error("Disconnected price digits");
    }
    const text = piece ? piece[1] + " * " + piece[2]!.replace(" ", "") : line.text.replace(/([,.]) /, "$1");
    const joined = { ...line, text, elements: [] };
    if (piece) formulas.push(joined);
    return joined;
  });
  return { lines: derived, formulas };
}

// Once a till layout is identified, a failed payment or pairing check
// must not fall through to the ordinary one-piece parser.
export function requiresTaggedEuroColumn(lines: NativeReceiptOcrLine[]) {
  return lines.some(l => /^SUMME$/i.test(l.text.trim()))
    && lines.some(l => /^EUR$/i.test(l.text.trim()))
    && !lines.some(isPieceContinuation) && !lines.some(isKilogramCalculation)
    && (lines.some(l => /^Geg\. (?:VISA|EC-CASH)$/i.test(l.text.trim()))
      || (lines.some(l => /^Posten: \d+$/i.test(l.text.trim())) && lines.some(l => /^Bar$/i.test(l.text.trim()))));
}

export function reconstructAndroidPriceColumn(native: NativeReceiptOcrResult, version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 = 20) {
  const layout = version >= 13 && euroTableLayout(native.lines, version);
  if (layout) return internationalEuroColumn(native, layout, version);
  if (version >= 11 && requiresCountedEuroColumn(native.lines)) return countedEuroColumn(native);
  const split = version >= 12 && hasSplitPieceCount(native.lines);
  const pieces = split ? prepareSplitPieces(native) : undefined;
  if (split && !pieces) return;
  if (pieces) native = { ...native, lines: pieces.lines };
  if (version >= 8 && requiresTotalLayout(native.lines, version)) {
    return euroTotalColumn(native, version >= 10);
  }
  if (version >= 9 && requiresTaggedEuroColumn(native.lines)) return taggedEuroColumn(native);
  const tilted = version >= 5 ? alignCardFooter(native) : undefined;
  const source = tilted?.lines ?? native.lines;
  const hasWeight = version >= 7 && source.some(isKilogramCalculation);
  const weights = hasWeight ? readKilogramRows(source) : [];
  if (hasWeight && (!weights.length || weights.some(row => row.currency !== "EUR")
    || source.some(l => isKilogramCalculation(l) && !weights.some(w => w.line === l || w.unit === l))
    || source.some(l => /^(?:DKK|SEK|USD|GBP|CHF|PLN|TRY|CAD|AUD)$/i.test(l.text.trim())))) return;
  const counted = /^su(?:mm|nn)e \[([1-9]\d?)\]$/i;
  const headers = source.filter((l) => /^(?:pre[ij]s\s+)?EUR$/i.test(l.text.trim()) && l.bounds && l.bounds.left > native.imageWidth / 2);
  const sums = tilted ? [tilted.sum] : source.filter((l) => (/^summee?$/i.test(l.text.trim()) || (hasWeight && counted.test(l.text))) && l.bounds);
  if (sums.length !== 1) return;
  const above = headers.filter((l) => l.bounds!.bottom < sums[0]!.bounds!.top);
  if (above.length !== 1) return;
  const header = above[0]!;
  const sum = sums[0]!;
  const stockCount = counted.exec(sum.text)?.[1];
  const hasPieces = version >= 6 && source.some(isPieceContinuation);
  const prices = source.flatMap(({ text, bounds }) => bounds
    && bounds.top > header.bounds!.bottom && bounds.bottom < sum.bounds!.top
    && bounds.left > native.imageWidth / 2 && (/^-?\d+[.,]\d{2}/.test(text) || ((tilted || hasPieces || hasWeight) && /^\d+[.,] \d{2} [AB]$/i.test(text)))
    ? [bounds] : []);
  if (prices.length < 3) return;
  // A stray number between columns must not redefine the price column.
  const heights = prices.map((b) => b.bottom - b.top).sort((a, b) => a - b);
  const height = heights[Math.floor(heights.length / 2)]!;
  const edge = Math.min(...prices.map((b) => b.left));
  if (prices.some((b) => b.left - edge > (tilted ? 3 : 2) * height)) return;
  if (stockCount && (sum.bounds!.right >= edge || source.some(l => l.bounds && l.bounds.top > sum.bounds!.bottom && /\d/.test(l.text)))) return;
  if (!stockCount && !tilted && !/^summe$/i.test(sum.text)) {
    // A duplicated final letter is only a possible total. Require a second
    // equal payment in the footer and a card label on the same margin.
    const footer = source.filter(({ bounds }) => bounds && bounds.top >= sum.bounds!.top
      && bounds.top < sum.bounds!.bottom + 2 * height);
    const amounts = footer.filter((l) => l.bounds!.left > sum.bounds!.right && /^\d+[,.] *\d{2}$/.test(l.text));
    if (amounts.length !== 2 || amounts[0]!.text !== amounts[1]!.text
      || !footer.some((l) => /^(?:Visa|Kartenzahlung)$/i.test(l.text)
        && Math.abs(l.bounds!.left - sum.bounds!.left) < height)) return;
  }
  const body = weights.length ? source.filter(l => !weights.some(w => l === w.unit)) : source;
  const prepared = hasPieces || hasWeight ? prepareColumnAmounts(body, header, sum, edge) : undefined;
  const lines = joinCounts(prepared?.lines ?? body, edge).flatMap((line) => {
    if (weights.some(w => w.line === line)) return [{ ...line, elements: [] }];
    if (line === header) return [{ ...line, text: "EUR", elements: [] }];
    if (line === sum) return [{ ...line, text: "SUMME", elements: [] }];
    return splitContinuation(line);
  });
  const { result, issues } = normalizeNativeReceiptOcr({ ...native, lines });
  if (stockCount) {
    const totals = result.observations.filter(o => /\bsumme\b/i.test(o.text));
    if (totals.length !== 1 || totals[0]!.text !== "SUMME") return;
    totals[0]!.printedStockCount = Number(stockCount);
  }
  for (const w of weights) {
    const box = w.line.bounds!;
    if (box.top <= header.bounds!.bottom || (box.top + box.bottom) / 2 >= sum.bounds!.top
      || (w.unit?.bounds?.right ?? box.right) >= edge || w.charge.bounds!.left < edge) return;
    const matches = result.observations.filter(o => o.text === w.line.text && o.x === box.left / native.imageWidth
      && o.y === (native.imageHeight - box.bottom) / native.imageHeight);
    if (matches.length !== 1) return;
    matches[0]!.weighed = { grams: w.grams, paidMinor: w.paidMinor,
      priceY: (native.imageHeight - w.charge.bounds!.bottom) / native.imageHeight };
  }
  for (const formula of prepared?.formulas ?? []) {
    const matches = result.observations.filter(o => o.text === formula.text && o.x === formula.bounds!.left / native.imageWidth
      && o.y === (native.imageHeight - formula.bounds!.bottom) / native.imageHeight);
    if (matches.length !== 1) throw new Error("Missing piece calculation");
    matches[0]!.pieceContinuation = true;
  }
  if (tilted) {
    // Normalize only the derived price text. Keep the original token
    // membership, confidence and submitted digest untouched.
    for (const observation of result.observations) {
      if (observation.x >= edge / native.imageWidth) {
        observation.text = observation.text.replace(/^(\d+[,.]) (?=\d{2} [AB]$)/i, "$1");
      }
    }
  }
  // An unexplained mixed price or missing location stays in recovery. A
  // decimal volume in a label and a tax suffix on one price can be reviewed.
  const footerStart = version >= 4 ? cashFooter(source, sum, height) : undefined;
  const reviewable = source.every((line) => line.bounds && (line.bounds.top > sum.bounds!.bottom || !line.elements.length
    || line.elements.map((e) => e.text.trim()).join(" ") === line.text.trim()))
    && issues.every((issue) => {
      const line = lines.find((l) => l.id === issue.lineId);
      if (!line?.bounds || issue.reason !== "ambiguous-amount") return false;
      if (tilted?.taxTop !== undefined && line.bounds.top >= tilted.taxTop
        && /^[AB] \d{1,2}[,.]\d{2}%?$/.test(line.text)) return true;
      if (footerStart !== undefined && line.bounds.top >= footerStart) {
        // A reconciled tender is not permission to discard arbitrary prices.
        const text = line.text.trim();
        return /^[AB]\s*\d+[,.]\d{2}%$/i.test(text)
          || /^Datum:\s*\d{2}\.\d{2}\.\d{2,4}\s+Zeit:\s*\d{2}:\d{2}:\d{2}\s+Bon:\s*\d+$/i.test(text)
          || /^\d+[,.]\d{2}\s+EUR\s+gespart\.?$/i.test(text);
      }
      if (stockCount && line.bounds.left < edge && line.bounds.top > header.bounds!.bottom && line.bounds.bottom < sum.bounds!.top
        && isCountedReceiptLabel(line.text)) return true;
      if (line.bounds.left >= edge) return /^-?\d+[,.]\d{2} [AB][#W]?$/i.test(line.text);
      return /^[^,.]*\d+[,.]\d{2}(?:ml|kg|l|g|\.)$/i.test(line.text);
    });
  return {
    result, priceColumn: edge / native.imageWidth, reviewable,
    ...(pieces && { storeName: pieces.storeName }),
    tiltedTotal: tilted?.totalMinor, footerReferenceId: tilted?.referenceId,
  };
}
