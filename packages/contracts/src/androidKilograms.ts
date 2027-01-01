import type { NativeReceiptOcrResult } from "./receiptOcr.js";

type Line = NativeReceiptOcrResult["lines"][number];
const formula = /^(\d{1,2})[.,] ?(\d{3}) kg ?[x×] (\d{1,5})[.,] ?(\d{2})(?: (EUR|€|DKK|SEK)\/kg)?$/i;
const suffix = /^(EUR|€|DKK|SEK)\/kg$/i;

export function isKilogramCalculation(line: { text: string }) {
  // Partial formulas must not go through the ordinary one-piece parser.
  return /(?:^\d+[.,] ?\d{3}\s*kg\b|\d\s*kg\s*[x×*@]|\/\s*kg\b)/i.test(line.text);
}

export function alignedTokens(line: Line) {
  const box = line.bounds;
  const parts = line.elements;
  if (!box || !parts.length || parts.map(p => p.text).join(" ") !== line.text) return false;
  const mid = (box.top + box.bottom) / 2;
  return parts.every(({ bounds: b }, i) => {
    const prev = parts[i - 1]?.bounds;
    return b && b.left >= box.left && b.right <= box.right && b.top >= box.top && b.bottom <= box.bottom
      && b.top <= mid && b.bottom >= mid
      && (!prev || (prev.right <= b.left && (!/[.,]$/.test(parts[i - 1]!.text)
        || b.left - prev.right <= (prev.bottom - prev.top) / 2)));
  });
}

// Independent checks for preview. Only the EUR column path can attach a
// weight to a product, after validating label order and the receipt total.
export function readKilogramRows(lines: Line[]) {
  const rows = lines.flatMap(line => {
    const m = formula.exec(line.text);
    const box = line.bounds;
    if (!m || !box || !alignedTokens(line)) return [];
    const height = box.bottom - box.top;
    const center = (box.top + box.bottom) / 2;
    const units = lines.filter(({ bounds: b, text }) => b && suffix.test(text)
      && b.left >= box.right && b.left - box.right <= height * 1.5
      && Math.abs((b.top + b.bottom) / 2 - center) < height / 3);
    if (units.length !== (m[5] ? 0 : 1)) return [];
    const unit = units[0];
    if (unit && !alignedTokens(unit)) return [];
    const code = (m[5] ?? unit?.text.split("/")[0])?.toUpperCase();
    if (!code) return [];
    const grams = Number(m[1] + m[2]!);
    const rateMinor = Number(m[3] + m[4]!);
    const product = grams * rateMinor;
    // Integer grams × hundredths per kilogram. Don't infer a tie-breaking rule.
    if (!product || product % 1000 === 500) return [];
    const paidMinor = Math.floor((product + 500) / 1000);
    if (!paidMinor) return [];
    const right = unit?.bounds?.right ?? box.right;
    const charges = lines.filter(({ bounds: b, text }) => {
      if (!b || b.left <= right || !/\d/.test(text)) return false;
      const gap = center - (b.top + b.bottom) / 2;
      return gap > height * 0.35 && gap <= height * 1.7;
    });
    const charge = charges[0];
    const price = charge?.text.match(/^(\d{1,5})[.,] ?(\d{2})(?: [AB])?$/i);
    if (charges.length !== 1 || !charge || !price || Number(price[1] + price[2]!) !== paidMinor
      || (charge.elements.length && charge.elements.map(e => e.text).join(" ") !== charge.text)) return [];
    return [{ line, unit, charge, grams, rateMinor, paidMinor, currency: code === "€" ? "EUR" : code }];
  });
  return rows.filter(row => !rows.some(other => other !== row
    && (other.charge === row.charge || (row.unit && other.unit === row.unit))));
}
