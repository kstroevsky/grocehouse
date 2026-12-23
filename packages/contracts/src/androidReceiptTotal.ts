import { normalizeNativeReceiptOcr, type NativeReceiptOcrResult } from "./receiptOcr.js";

type Line = NativeReceiptOcrResult["lines"][number];
type Located = Line & { bounds: NonNullable<Line["bounds"]> };

function located(line: Line): line is Located {
  return !!line.bounds && line.bounds.right > line.bounds.left && line.bounds.bottom > line.bounds.top;
}

const center = (line: Located) => (line.bounds.top + line.bounds.bottom) / 2;
const height = (line: Located) => line.bounds.bottom - line.bounds.top;
const sameRow = (a: Located, b: Located) =>
  Math.abs(center(a) - center(b)) <= Math.min(height(a), height(b)) * 0.65;
const consistent = (line: Line) => !line.elements.length || line.elements.map(e => e.text).join(" ") === line.text;
const labelText = (line: Line) => line.text.trim().normalize("NFD").replace(/\p{M}/gu, "").toUpperCase();
const totalLabel = /^(?:TOTAL(?: \(\)| B\/)?|TOTALE|TOTAAL|SUMA PLN|YHTEENSA|ATT BETALA|A PAYER|TOTAL A PAGAR|SUMME|GESAMTBETRAG|ZU ZAHLEN)(?: (?:EUR|€))?:?$/;
const money = /^(€|E|£|\$)?(\d{1,5})[.,] ?(\d{2})(?: (EUR|PLN|SEK|DKK))?$/;
const euroPrice = /^€(\d{1,5})[.,](\d{2})$/;

function rightAmount(anchor: Located, lines: Located[]) {
  const values = lines.filter(l => l.bounds.left > anchor.bounds.right && sameRow(l, anchor) && /\d/.test(l.text));
  return values.length === 1 && consistent(values[0]!) ? values[0] : undefined;
}

// Only the existing German parser can read a lone SUMME. Other explicit
// totals must not be interpreted by its generic amount or tender fallback.
export function requiresTotalLayout(lines: readonly Line[]) {
  const anchors = lines.filter(l => totalLabel.test(labelText(l)));
  return anchors.length > 1 || anchors.some(l => !/^SUMME\b/.test(labelText(l)));
}

// A total hint never supplies a currency from locale or country metadata.
// Keep tax, subtotal, change and payment labels out of the candidate set.
export function readAndroidReceiptTotal(native: NativeReceiptOcrResult) {
  const lines = native.lines.filter(located);
  const labels = native.lines.filter(l => totalLabel.test(labelText(l)));
  const label = labels[0];
  if (labels.length !== 1 || !label || !located(label) || !consistent(label) || center(label) < native.imageHeight * 0.3) return;
  const amount = rightAmount(label, lines);
  if (!amount || amount.bounds.left < native.imageWidth / 2) return;
  const parsed = money.exec(amount.text.trim());
  if (!parsed || (parsed[1] && parsed[4])) return;
  const minor = Number(parsed[2] + parsed[3]!);
  if (!minor) return;
  const marker = parsed[1] ?? parsed[4];
  const currency = marker === "€" ? "EUR" : marker === "£" ? "GBP" : marker;
  const between = lines.filter(l => l.bounds.left >= label.bounds.right && l.bounds.right <= amount.bounds.left
    && sameRow(l, label));
  if (between.length > 1 || between.some(l => !/^(?:EUR|€|PLN|SEK|DKK)$/i.test(l.text))) return;
  const named = labelText(label).match(/ (EUR|€|PLN):?$/)?.[1];
  const symbols = [currency, named, between[0]?.text.toUpperCase()]
    .filter((code): code is string => !!code)
    .map(code => code === "€" || code === "E" ? "EUR" : code);
  if (new Set(symbols).size > 1) return;
  const eft = lines.filter(l => labelText(l) === "EFT" && center(l) > center(label));
  const paid = eft.length === 1 ? rightAmount(eft[0]!, lines) : undefined;
  const payment = paid && euroPrice.exec(paid.text);
  const matchedEft = paid !== amount && !!payment && Number(payment[1] + payment[2]!) === minor;
  // A lone OCR "E" is not a euro sign. Require independent explicit evidence.
  if ((marker === "E" || (currency === "EUR" && eft.length)) && !matchedEft) return;
  return { label, amount, minor, currency: symbols[0], matchedEft };
}

// Only a complete, explicitly euro-denominated item block can enter the
// existing guarded column parser. The payment is corroboration, never a row.
export function euroTotalColumn(native: NativeReceiptOcrResult) {
  const total = readAndroidReceiptTotal(native);
  if (!total || total.currency !== "EUR" || !total.matchedEft || !/^TOTAL:?$/.test(labelText(total.label))) return;
  const lines = native.lines.filter(located);
  if (lines.length !== native.lines.length || !lines.every(consistent)
    || !/^[€E]\d{1,5}[.,]\d{2}$/.test(total.amount.text)
    || lines.some(l => /[$£]|\b(?:USD|GBP|PLN|SEK|DKK|CHF|CAD|AUD)\b/i.test(l.text))) return;
  const headers = lines.filter(l => /^VAT: [A-Z0-9]+$/i.test(l.text) && center(l) < center(total.label));
  const analysis = lines.filter(l => labelText(l) === "VAT ANALYSIS");
  if (headers.length !== 1 || analysis.length !== 1 || center(analysis[0]!) <= center(total.label)) return;
  const tender = lines.filter(l => labelText(l) === "EFT");
  const paidBy = lines.filter(l => labelText(l) === "PAID BY:");
  if (tender.length !== 1 || paidBy.length !== 1 || center(tender[0]!) <= center(analysis[0]!)
    || paidBy[0]!.bounds.right >= tender[0]!.bounds.left
    || Math.abs(center(paidBy[0]!) - center(tender[0]!)) > height(paidBy[0]!)) return;
  const start = center(headers[0]!);
  const end = center(total.label);
  if (lines.some(l => (center(l) <= start && /€|\d[.,] *\d{2}/.test(l.text))
    || (center(l) >= center(analysis[0]!) && /€/.test(l.text) && !sameRow(l, tender[0]!))
    || (center(l) >= end && /\b(?:discount|coupon|subtotal|refund|cash|change|balance|total)\b/i.test(l.text) && l !== total.label)
    || (center(l) >= end && center(l) < center(analysis[0]!) && l !== total.label && l !== total.amount))) return;
  const body = lines.filter(l => center(l) > start && center(l) < end && l !== total.amount);
  const charges = body.filter(l => euroPrice.test(l.text));
  if (charges.length < 2 || body.length !== charges.length * 2) return;
  const edge = Math.min(...charges.map(l => l.bounds.left));
  if (edge < native.imageWidth / 2) return;
  const names = body.filter(l => l.bounds.right < edge);
  if (names.length !== charges.length) return;
  let sum = 0;
  for (const charge of charges) {
    const matches = names.filter(name => sameRow(name, charge));
    const name = matches[0];
    if (matches.length !== 1 || !name || rightAmount(name, body) !== charge
      || Math.abs(charge.bounds.right - total.amount.bounds.right) > height(charge)
      || !/^\p{L}/u.test(name.text) || /[€£$%]|\d[.,]\d|\b(?:discount|deposit|bag|coupon|change|tax|vat|subtotal|refund|cash|card|eft|total|summe|fee|savings|voucher|balance|return)\b/i.test(name.text)) return;
    const match = euroPrice.exec(charge.text)!;
    const minor = Number(match[1] + match[2]!);
    if (!minor) return;
    sum += minor;
  }
  if (sum !== total.minor) return;
  const derived = [
    ...names,
    ...charges.map(l => ({ ...l, text: l.text.slice(1), elements: [] })),
    { ...total.label, text: "SUMME", elements: [] },
    { ...total.amount, text: total.amount.text.slice(1), elements: [] },
  ];
  const { result, issues } = normalizeNativeReceiptOcr({ ...native, lines: derived });
  if (issues.length || result.observations.length !== derived.length) return;
  // The paired total can sit just above the label center on tilted paper.
  // Keep the original box and exclude this amount from the product rows.
  result.observations.at(-1)!.totalRecovery = true;
  return { result, priceColumn: edge / native.imageWidth, reviewable: true,
    tiltedTotal: undefined, footerReferenceId: undefined };
}
