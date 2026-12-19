import { normalizeNativeReceiptOcr } from "@groceries/contracts";
import { previewReceiptPriceColumn } from "@groceries/domain";
import type { NativeReceiptOcrElement, NativeReceiptOcrLine, NativeReceiptOcrResult } from "../../../modules/receipt-ocr";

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
    if (!unit || units.length !== 1 || !count || counts.length !== 1 || consumed.has(count)) {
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

export function previewPriceColumn(native: NativeReceiptOcrResult) {
  const headers = native.lines.filter((l) => /^(?:pre[ij]s\s+)?EUR$/i.test(l.text.trim()) && l.bounds && l.bounds.left > native.imageWidth / 2);
  const sums = native.lines.filter((l) => /^summee?$/i.test(l.text.trim()) && l.bounds);
  if (sums.length !== 1) return;
  const above = headers.filter((l) => l.bounds!.bottom < sums[0]!.bounds!.top);
  if (above.length !== 1) return;
  const header = above[0]!;
  const sum = sums[0]!;
  const prices = native.lines.flatMap(({ text, bounds }) => bounds
    && bounds.top > header.bounds!.bottom && bounds.bottom < sum.bounds!.top
    && bounds.left > native.imageWidth / 2 && /^-?\d+[.,]\d{2}/.test(text) ? [bounds] : []);
  if (prices.length < 3) return;
  // A stray number between columns must not redefine the price column.
  const heights = prices.map((b) => b.bottom - b.top).sort((a, b) => a - b);
  const height = heights[Math.floor(heights.length / 2)]!;
  const edge = Math.min(...prices.map((b) => b.left));
  if (prices.some((b) => b.left - edge > 2 * height)) return;
  if (!/^summe$/i.test(sum.text)) {
    // A duplicated final letter is only a possible total. Require a second
    // equal payment in the footer and a card label on the same margin.
    const footer = native.lines.filter(({ bounds }) => bounds && bounds.top >= sum.bounds!.top
      && bounds.top < sum.bounds!.bottom + 2 * height);
    const amounts = footer.filter((l) => l.bounds!.left > sum.bounds!.right && /^\d+[,.] *\d{2}$/.test(l.text));
    if (amounts.length !== 2 || amounts[0]!.text !== amounts[1]!.text
      || !footer.some((l) => /^(?:Visa|Kartenzahlung)$/i.test(l.text)
        && Math.abs(l.bounds!.left - sum.bounds!.left) < height)) return;
  }
  const lines = joinCounts(native.lines, edge).flatMap((line) => {
    if (line === header) return [{ ...line, text: "EUR", elements: [] }];
    if (line === sum) return [{ ...line, text: "SUMME", elements: [] }];
    return splitContinuation(line);
  });
  const { result } = normalizeNativeReceiptOcr({ ...native, lines });
  return previewReceiptPriceColumn(result, edge / native.imageWidth);
}
