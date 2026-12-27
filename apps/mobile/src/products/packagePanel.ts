import type { NativeReceiptOcrLine, NativeReceiptOcrResult } from "../../modules/receipt-ocr";
import type { ManualProductFieldEdit } from "@groceries/contracts";

type Nutrient = keyof Extract<ManualProductFieldEdit, { fieldName: "nutriments" }>["value"];
const patterns: [Nutrient, RegExp][] = [
  ["energy-kcal_100g", /^(?:brennwert|energie|energy)\s*:?\s*(?:\d+(?:[.,]\d{1,2})?\s*kj\s*\/?\s*)?(\d+(?:[.,]\d{1,2})?)\s*kcal$/i],
  ["proteins_100g", /^(?:eiweiß|eiweiss|proteins?)\s*:?\s*(\d+(?:[.,]\d{1,2})?)\s*g$/i],
  ["fat_100g", /^(?:fett|fat|total fat)\s*:?\s*(\d+(?:[.,]\d{1,2})?)\s*g$/i],
  ["carbohydrates_100g", /^(?:kohlenhydrate|carbohydrates?)\s*:?\s*(\d+(?:[.,]\d{1,2})?)\s*g$/i],
];

function readable(line: NativeReceiptOcrLine, threshold = 0.8) {
  return [line.confidence, ...line.elements.map(element => element.confidence)]
    .every(value => value === null || (value >= threshold && value <= 1));
}

function sameRow(a: NativeReceiptOcrLine, b: NativeReceiptOcrLine) {
  const x = a.bounds!;
  const y = b.bounds!;
  const overlap = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top);
  const shorter = Math.min(x.bottom - x.top, y.bottom - y.top);
  const taller = Math.max(x.bottom - x.top, y.bottom - y.top);
  return taller <= shorter * 1.8 && overlap >= 0.55 * shorter;
}

function columnHeading(lines: NativeReceiptOcrLine[]) {
  const headers = lines.filter(line => /\b100\s*g\b/i.test(line.text));
  const line = headers[0];
  if (headers.length !== 1 || !line || !readable(line, 0.55) || (line.confidence ?? 0) < 0.7) return;
  const box = line.bounds!;
  const text = line.text.trim();
  if (/^(?:(?:durchschnittliche\s+)?(?:nährwerte|nährwertangaben|nutrition(?: facts)?|typical values)\s*:?\s*)?(?:je|pro|per)\s*100\s*g$/i.test(text)) {
    return { text, box, top: box.top, line };
  }
  if (!/^100\s*g$/i.test(text)) return;
  const prefixes = lines.filter(other => {
    const b = other.bounds!;
    return /^(je|pro|per)$/i.test(other.text.trim()) && readable(other) && b.bottom <= box.top
      && box.top - b.bottom < box.bottom - box.top && b.right >= box.left && b.left <= box.right;
  });
  const prefix = prefixes[0];
  if (prefixes.length !== 1 || !prefix) return;
  return { text: prefix.text + " " + text, box, top: prefix.bounds!.top, line };
}

function parseRow(text: string) {
  for (const [key, pattern] of patterns) {
    const match = pattern.exec(text);
    if (!match || /^0\d/.test(match[1]!)) continue;
    const value = Number(match[1]!.replace(",", "."));
    if (Number.isFinite(value) && value <= (key === "energy-kcal_100g" ? 900 : 100)) return { key, value, text };
  }
}

// A second column is a cross-check only. Never copy or convert its amounts.
// Require separate heading boxes and a complete aligned pair on each used row.
function pairedColumnPanel(lines: NativeReceiptOcrLine[], width: number, height: number) {
  const headers = lines.filter(l => /\b100\s*g\b/i.test(l.text));
  const first = headers[0];
  if (headers.length !== 1 || !first || !/^(?:per|je|pro)\s*100\s*g$/i.test(first.text.trim())
    || !readable(first, 0.7)) return;
  const left = first.bounds!;
  const adjacent = lines.filter(l => l !== first && sameRow(first, l)
    && /\d|\b(?:per|je|pro|serving|portion)\b/i.test(l.text));
  const second = adjacent[0];
  if (adjacent.length !== 1 || !second || second.bounds!.left <= left.right
    || !/^(?:per|je|pro)\s+(?:serving|portion|[1-9]\d{0,2}\s*g)(?:\s+%RI\*?)?$/i.test(second.text.trim())
    || (second.confidence ?? 0) < 0.7) return;
  const right = second.bounds!;
  const rows: { key: Nutrient; text: string; value: number }[] = [];
  let bottom = Math.max(left.bottom, right.bottom);
  for (const label of lines) {
    const box = label.bounds!;
    if ((box.top + box.bottom) / 2 <= left.bottom || box.right >= left.left || !readable(label, 0.65)) continue;
    const cells = lines.filter(l => l !== label && sameRow(label, l) && !/^<?\d+%$/.test(l.text.trim()))
      .sort((a, b) => a.bounds!.left - b.bounds!.left);
    if (cells.length > 2) continue;
    const [target, portion] = cells;
    if (!target || !portion) continue;
    // Overlap is not transitive. A box between rows can align with two
    // different names even when the names themselves do not overlap.
    if (lines.some(l => l !== label && l.bounds!.right < left.left
      && (sameRow(l, target) || sameRow(l, portion)))) continue;
    const a = target.bounds!;
    const b = portion.bounds!;
    if (a.left <= box.right || a.right >= b.left || !sameRow(target, portion)
      || Math.abs(a.right - left.right) > (left.right - left.left) / 4
      || b.left < left.right || b.right < right.left || b.right > right.right + (right.right - right.left) / 4
      || !readable(target, 0.7)) continue;
    const value = parseRow(label.text.trim() + " " + target.text.trim());
    if (!value || !parseRow(label.text.trim() + " " + portion.text.trim())) continue;
    if (rows.some(row => row.key === value.key)) return;
    rows.push(value);
    bottom = Math.max(bottom, box.bottom, a.bottom, b.bottom);
  }
  if (!rows.length) return;
  const originY = Math.max(0, Math.min(left.top, right.top) - 12);
  return { heading: first.text, adjacentHeading: second.text, rows,
    crop: { originX: 0, originY, width, height: Math.min(height, bottom + 12) - originY } };
}

// ML Kit often returns entire columns in order. Never zip the columns:
// a missing value would move every subsequent amount to the wrong nutrient.
export function readPackagePanel(image: NativeReceiptOcrResult) {
  const { imageWidth: width, imageHeight: height, lines } = image;
  if (image.rotationDegrees !== 0 || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width <= 0 || height <= 0 || !lines.length || lines.length > 50) return;
  if (lines.some(({ bounds: b, text }) => !b || ![b.left, b.top, b.right, b.bottom].every(Number.isSafeInteger)
    || b.left < 0 || b.top < 0 || b.right > width || b.bottom > height
    || b.left >= b.right || b.top >= b.bottom || text.length > 160
    || /^[<>≤≥]$/.test(text.trim()) || /prepared|zubereitet|drained|abgetropft|\d\s*ml\b/i.test(text))) return;
  if (lines.some(l => /portion|serving|%|\b(?:per|je|pro)\s+(?!\s*100\s*g\b)/i.test(l.text))) {
    return pairedColumnPanel(lines, width, height);
  }
  const header = columnHeading(lines);
  if (!header) return;
  // A second heading or amount must never slip through the single-column path.
  if (lines.some(l => l !== header.line && sameRow(l, header.line) && /\d/.test(l.text))) return;
  const body = lines.filter(l => (l.bounds!.top + l.bounds!.bottom) / 2 > header.box.bottom).sort((a, b) => a.bounds!.top - b.bounds!.top);
  const rows: { key: Nutrient; text: string; value: number }[] = [];
  let bottom = header.box.bottom;
  const consumed = new Set<NativeReceiptOcrLine>();
  for (const line of body) {
    if (consumed.has(line)) continue;
    const box = line.bounds!;
    if (/\d\s*g\b.*\d\s*g\b/i.test(line.text)) return;
    const peers = body.filter(other => other !== line && sameRow(line, other));
    if (peers.length > 1) return;
    const other = peers[0];
    if (other && other.bounds!.left < box.left) continue;
    if (!other && box.top < bottom - (box.bottom - box.top) * 0.5) return;
    let text = line.text.trim();
    if (other) {
      const cell = other.bounds!;
      const center = (cell.left + cell.right) / 2;
      const wideEnergy = /^(energy|energie|brennwert)\s*:?$/i.test(text) && cell.right >= header.box.left;
      if (cell.left <= box.right || (center < header.box.left && !wideEnergy) || center > header.box.right
        || /\d|[<>≤≥]/.test(text)) return;
      text += " " + other.text.trim();
      bottom = Math.max(bottom, box.bottom, cell.bottom);
      // Some energy cells stack kJ above kcal. Require both printed units
      // and the same column, with no adjacent label on the kcal line.
      if (/^(energy|energie|brennwert)\s*:?\s*\d+(?:[.,]\d+)?\s*kj$/i.test(text)) {
        const kcal = body.find(l => l.bounds!.top >= bottom);
        if (!kcal || !/^\d+(?:[.,]\d{1,2})?\s*kcal$/i.test(kcal.text.trim())) continue;
        const b = kcal.bounds!;
        if (b.top - bottom > cell.bottom - cell.top || b.right <= cell.left || b.left >= cell.right
          || body.some(l => l !== kcal && sameRow(l, kcal))) return;
        consumed.add(kcal);
        bottom = b.bottom;
        if (!readable(kcal)) continue;
        text += " / " + kcal.text.trim();
      }
      if (!readable(line, 0.65) || !readable(other, 0.65)) continue;
    } else {
      bottom = Math.max(bottom, box.bottom);
      if (/^\d/.test(text)) return;
      if (!readable(line)) continue;
    }
    const proposal = parseRow(text);
    if (!proposal) continue;
    if (rows.some(row => row.key === proposal.key)) return;
    rows.push(proposal);
  }
  if (!rows.length) return;
  const originY = Math.max(0, header.top - 12);
  return { heading: header.text, rows,
    crop: { originX: 0, originY, width, height: Math.min(height, bottom + 12) - originY } };
}

export type PackagePanel = NonNullable<ReturnType<typeof readPackagePanel>> & { adjacentHeading?: string; uri: string; release(): void };
