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
  return overlap >= 0.6 * Math.max(x.bottom - x.top, y.bottom - y.top);
}

function columnHeading(lines: NativeReceiptOcrLine[]) {
  const headers = lines.filter(line => /\b100\s*g\b/i.test(line.text));
  const line = headers[0];
  if (headers.length !== 1 || !line || !readable(line, 0.55) || (line.confidence ?? 0) < 0.7) return;
  const box = line.bounds!;
  const text = line.text.trim();
  if (/^(?:(?:durchschnittliche\s+)?(?:nährwerte|nährwertangaben|nutrition(?: facts)?|typical values)\s*:?\s*)?(?:je|pro|per)\s*100\s*g$/i.test(text)) {
    return { text, box, top: box.top };
  }
  if (!/^100\s*g$/i.test(text)) return;
  const prefixes = lines.filter(other => {
    const b = other.bounds!;
    return /^(je|pro|per)$/i.test(other.text.trim()) && readable(other) && b.bottom <= box.top
      && box.top - b.bottom < box.bottom - box.top && b.right >= box.left && b.left <= box.right;
  });
  const prefix = prefixes[0];
  if (prefixes.length !== 1 || !prefix) return;
  return { text: prefix.text + " " + text, box, top: prefix.bounds!.top };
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
    || /portion|serving|prepared|zubereitet|\d\s*ml\b|%|\b(?:per|je|pro)\s+(?!\s*100\s*g\b)/i.test(text))) return;
  const header = columnHeading(lines);
  if (!header) return;
  // A second heading or amount beside the reference can indicate a serving column.
  if (lines.some(l => l.bounds !== header.box && l.bounds!.top < header.box.bottom
    && l.bounds!.bottom > header.box.top && /\d/.test(l.text))) return;
  const body = lines.filter(l => l.bounds!.top >= header.box.bottom).sort((a, b) => a.bounds!.top - b.bounds!.top);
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
      if (cell.left <= box.right || center < header.box.left || center > header.box.right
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
    for (const [key, pattern] of patterns) {
      const match = pattern.exec(text);
      if (!match) continue;
      const value = Number(match[1]!.replace(",", "."));
      if (!Number.isFinite(value) || value > (key === "energy-kcal_100g" ? 900 : 100)) continue;
      if (rows.some(row => row.key === key)) return;
      rows.push({ key, value, text });
    }
  }
  if (!rows.length) return;
  const originY = Math.max(0, header.top - 12);
  return { heading: header.text, rows,
    crop: { originX: 0, originY, width, height: Math.min(height, bottom + 12) - originY } };
}

export type PackagePanel = NonNullable<ReturnType<typeof readPackagePanel>> & { uri: string; release(): void };
