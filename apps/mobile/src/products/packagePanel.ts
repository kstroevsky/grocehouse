import type { NativeReceiptOcrLine, NativeReceiptOcrResult } from "../../modules/receipt-ocr";
import type { ManualProductFieldEdit } from "@groceries/contracts";

type Nutrient = keyof Extract<ManualProductFieldEdit, { fieldName: "nutriments" }>["value"];
const patterns: [Nutrient, RegExp][] = [
  ["energy-kcal_100g", /^(?:brennwert|energie|energy)\s*:?\s*(?:\d+(?:[.,]\d{1,2})?\s*kj\s*\/?\s*)?(\d+(?:[.,]\d{1,2})?)\s*kcal$/i],
  ["proteins_100g", /^(?:eiweiß|eiweiss|proteins?)\s*:?\s*(\d+(?:[.,]\d{1,2})?)\s*g$/i],
  ["fat_100g", /^(?:fett|fat|total fat)\s*:?\s*(\d+(?:[.,]\d{1,2})?)\s*g$/i],
  ["carbohydrates_100g", /^(?:kohlenhydrate|carbohydrates?)\s*:?\s*(\d+(?:[.,]\d{1,2})?)\s*g$/i],
];

function readable(line: NativeReceiptOcrLine) {
  return [line.confidence, ...line.elements.map(element => element.confidence)]
    .every(value => value === null || (value >= 0.8 && value <= 1));
}

// Only propose complete rows in a single headed panel. Never join labels
// and amounts across OCR lines or infer another column from a blank cell.
export function readPackagePanel(image: NativeReceiptOcrResult) {
  const { imageWidth: width, imageHeight: height, lines } = image;
  if (image.rotationDegrees !== 0 || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width <= 0 || height <= 0 || !lines.length || lines.length > 50) return;
  if (lines.some(({ bounds: b, text }) => !b || ![b.left, b.top, b.right, b.bottom].every(Number.isSafeInteger)
    || b.left < 0 || b.top < 0 || b.right > width || b.bottom > height
    || b.left >= b.right || b.top >= b.bottom || text.length > 160
    || /portion|serving|prepared|zubereitet|\d\s*ml\b|\d\s*%/i.test(text))) return;
  const ordered = [...lines].sort((a, b) => a.bounds!.top - b.bounds!.top);
  const headers = ordered.filter(line => /\b100\s*g\b/i.test(line.text));
  const header = headers[0];
  if (!header || headers.length !== 1 || !readable(header)
    || !/^(?:(?:durchschnittliche\s+)?(?:nährwerte|nährwertangaben|nutrition(?: facts)?)\s*:?\s*)?(?:je|pro|per)\s*100\s*g$/i.test(header.text.trim())) return;
  const rows: { key: Nutrient; text: string; value: number }[] = [];
  let bottom = header.bounds!.bottom;
  for (const line of ordered.slice(ordered.indexOf(header) + 1)) {
    const box = line.bounds!;
    if (box.top < bottom || /^\s*\d/.test(line.text) || /\d\s*g\b.*\d\s*g\b/i.test(line.text)) return;
    bottom = box.bottom;
    for (const [key, pattern] of patterns) {
      const match = pattern.exec(line.text.trim());
      if (!match || !readable(line)) continue;
      const value = Number(match[1]!.replace(",", "."));
      if (!Number.isFinite(value) || value > (key === "energy-kcal_100g" ? 900 : 100)) continue;
      if (rows.some(row => row.key === key)) return;
      rows.push({ key, value, text: line.text });
    }
  }
  if (!rows.length) return;
  const originY = Math.max(0, header.bounds!.top - 12);
  return { heading: header.text, rows,
    crop: { originX: 0, originY, width, height: Math.min(height, bottom + 12) - originY } };
}

export type PackagePanel = NonNullable<ReturnType<typeof readPackagePanel>> & { uri: string; release(): void };
