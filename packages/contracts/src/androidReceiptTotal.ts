import { alignedTokens, isKilogramCalculation } from "./androidKilograms.js";
import { normalizeNativeReceiptOcr, type NativeReceiptOcrResult } from "./receiptOcr.js";

type Line = NativeReceiptOcrResult["lines"][number];
type Located = Line & { bounds: NonNullable<Line["bounds"]> };

export function located(line: Line): line is Located {
  return !!line.bounds && line.bounds.right > line.bounds.left && line.bounds.bottom > line.bounds.top;
}

export const center = (line: Located) => (line.bounds.top + line.bounds.bottom) / 2;
export const height = (line: Located) => line.bounds.bottom - line.bounds.top;
export const sameRow = (a: Located, b: Located) =>
  Math.abs(center(a) - center(b)) <= Math.min(height(a), height(b)) * 0.65;
const consistent = (line: Line) => !line.elements.length || line.elements.map(e => e.text).join(" ") === line.text;
const labelText = (line: Line) => line.text.trim().normalize("NFD").replace(/\p{M}/gu, "").toUpperCase();
const totalLabel = /^(?:TOTAL(?: \(\)| B\/)?|TOTALE|TOTAAL|SUMA PLN|YHTEENSA|ATT BETALA|A PAYER|TOTAL A PAGAR|SUMME|GESAMTBETRAG|ZU ZAHLEN)(?: (?:EUR|€))?:?$/;
// These labels also appear on receipts where the previous product or
// following payment can be closer than the total. Use only a tight row.
const frenchSummary = /^(?:MONTANT DU|TOTAL A PAYER(?: \(EUR\))?|TOTAL [1-9]\d? ARTICLE(?:S|\(S\))):?$/;
// Additional summary labels are only used by the read-only preview.
const previewLabel = /^(?:TOTAL\.{1,3}|TOTAL \(E\)|TOTAL AMOUNT:?|TOTAL NETO|TOTAL TO PAY|TOTALE COMPLESSIVO|NET TTC|ATT BETALA \( *\d+ ARTIKLAR *\)|TOTALT(?: \( *\d+ ARTIKKEL *\))?)$/;
const money = /^(€|E|£|\$)?(\d{1,5})[.,] ?(\d{2})(?: (EUR|PLN|SEK|DKK))?$/;
const euroPrice = /^€(\d{1,5})[.,](\d{2})$/;

function rightAmount(anchor: Located, lines: Located[]) {
  const values = lines.filter(l => l.bounds.left > anchor.bounds.right && sameRow(l, anchor) && /\d/.test(l.text));
  return values.length === 1 && consistent(values[0]!) ? values[0] : undefined;
}

// Source regions only. These rows can help a person locate the total even
// when the item block is incomplete. Never use them as a draft or currency.
const paymentLabel = /^(?:DEBIT CARD|CREDIT\/DEBIT|VISA|EFT|CARD|CARTE(?: CREDIT| BANCAIRE| BLEUE)?|CB(?: EMV| SANS CONTACT(?: VX)?)?|KARTE|KREDITKARTE|KARTENZAHLUNG(?: EUR)?|PAGAMENTO ELETTRONICO|TARJETAS|KORTTIMAKSU|KORTKOP|BANKPAS)$/;
const summaryLabel = /^(?:AMOUNT DUE|RESTE A PAYER|TOTAL CHF|TOTALE COMPLESSIV[O0]|TOTAL(?: A PAYER)?|ZU ZAHLEN|SUMME|TOTAAL|YHTEENSA|ATT BETALA)$/;

// Normalize only isolated heading variants, never amount digits. A
// normalized heading still needs an independent electronic payment.
function previewHeading(text: string) {
  if (/^(?:TOTALL|TOTA1)$/.test(text)) return "TOTAL";
  if (/^SU(?:M|MM|MN|NN)E(?: \[[1-9]\d?\])?$/.test(text)) return "SUMME";
  if (/^KARTENZAH LUNG(?: EUR)?$/.test(text)) return text.replace(" ", "");
  if (text.replace(/ /g, "") === "CREDIT/DEBIT") return "CREDIT/DEBIT";
  return text;
}

function paymentRows(native: NativeReceiptOcrResult, preview: boolean) {
  const lines = native.lines.filter(located);
  const missing = native.lines.length - lines.length;
  if (missing && (!preview || missing !== 1)) return;
  const heading = (l: Located) => {
    const text = labelText(l).replace(/:$/, "").replace(/^T *O *T *A *L$/, "TOTAL");
    return preview ? previewHeading(text) : text;
  };
  const summaries = lines.filter(l => summaryLabel.test(heading(l))).sort((a, b) => center(a) - center(b));
  const payments = lines.filter(l => paymentLabel.test(heading(l)));
  const label = summaries.at(-1), card = payments[0];
  if (!label || !card || payments.length !== 1 || summaries.length > 2
    || center(summaries[0]!) < native.imageHeight * 0.3 || center(card) <= label.bounds.bottom
    || center(card) - center(label) > 8 * Math.max(height(label), height(card))) return;
  const markers = new Set<string>();
  function row(name: Located) {
    if (!consistent(name) || name.bounds.left >= native.imageWidth / 2) return;
    const nearby = lines.filter(l => l.bounds.left > name.bounds.right && /\d/.test(l.text)
      && Math.abs(center(l) - center(name)) < Math.min(height(l), height(name)));
    // A neighbouring tax or amount-due row can enter the wider search
    // band. Keep only a unique same-row value, never the closest price.
    const values = preview && nearby.length > 1 ? nearby.filter(l => sameRow(l, name)) : nearby;
    if (nearby.some(l => !values.includes(l) && !lines.some(other => other !== name && other !== l
      && other.bounds.right < l.bounds.left && /\p{L}/u.test(other.text) && sameRow(l, other)))) return;
    const price = values[0];
    if (values.length !== 1 || !price || price.bounds.left <= native.imageWidth / 2 || !consistent(price)
      || lines.some(l => l !== name && l !== price && sameRow(l, price))) return;
    const match = /^(?:([€£$]) ?)?(\d{1,5})[.,](\d{2})(?: ?(€|EUR|CHF))?$/.exec(price.text);
    if (!match || (match[1] && match[4])) return;
    const marker = match[1] ?? match[4];
    if (marker) markers.add(marker === "€" ? "EUR" : marker);
    return { name, price, minor: Number(match[2] + match[3]!), shift: center(price) - center(name) };
  }
  const total = row(label), paid = row(card);
  if (!total?.minor || !paid || total.minor !== paid.minor || center(paid.price) <= total.price.bounds.bottom
    || (Math.abs(total.price.bounds.right - paid.price.bounds.right) > 2 * height(total.price)
      && !(preview && summaries.length === 2 && Math.abs(total.price.bounds.left - paid.price.bounds.left) < height(total.price)))
    || Math.abs(total.shift - paid.shift) > Math.min(height(total.price), height(paid.price)) / 2) return;
  // Android drops out-of-frame boxes when saving. Only the display
  // path may skip one clipped, non-monetary transaction reference.
  if (missing) {
    const ref = native.lines.find(l => !located(l));
    if (!ref || ref.bounds !== null || !consistent(ref) || ref.elements.length !== 6
      || !/^\d{2}\/\d{2}\/\d{2} \d{2}:\d{2} Ref \/Seq # \d+$/.test(ref.text)
      || ref.elements[5]!.bounds !== null
      || !ref.elements.slice(0, 5).every(e => e.bounds
        && e.bounds.top > Math.max(card.bounds.bottom, paid.price.bounds.bottom)
        && e.bounds.top > native.imageHeight * 0.9)) return;
  }
  if (summaries.length === 2) {
    const first = row(summaries[0]!);
    if (!first || first.minor !== total.minor || first.price === total.price
      || !/^(?:AMOUNT DUE TOTAL|TOTAL RESTE A PAYER)$/.test(heading(first.name) + " " + heading(label))) return;
  }
  if (heading(label) === "TOTAL CHF") markers.add("CHF");
  if (heading(card).endsWith(" EUR")) markers.add("EUR");
  if (lines.some(l => !summaries.includes(l) && (totalLabel.test(labelText(l)) || previewLabel.test(labelText(l))))) return;
  if (markers.size > 1 || (preview && lines.some(l => (frenchSummary.test(labelText(l)) && !summaries.includes(l))
    || /^(?:TOTA\(A\)L|TOTAL \(EURO?\))$/.test(labelText(l))))) return;
  const currency = markers.values().next().value;
  for (const line of lines) {
    if (center(line) < center(label)) continue;
    if (preview && heading(line) === "RENDU (ESPECES)" && center(line) > center(card)) {
      const change = row(line);
      if (!change || change.minor !== 0 || markers.size > 1) return;
      continue;
    }
    if (/^(?:CASH|CHANGE|REFUND|CREDIT NOTE|VOUCHER|REMISE|RENDU|RUECKGELD)\b/.test(heading(line))) return;
  }
  return { total, paid, currency };
}

export function readAndroidPaymentEvidence(native: NativeReceiptOcrResult, mode: "review" | "preview" = "review") {
  const match = paymentRows(native, false) ?? (mode === "preview" ? paymentRows(native, true) : undefined);
  if (!match) return mode === "preview" ? receiptFooterHint(native)?.strips : undefined;
  return [match.total, match.paid].map(({ name, price }) => ({ name, price }));
}

const amountDue = /^MONTANT DU:?$/;
const euroTaggedPrice = /^(\d{1,5})[.,](\d{2}) EUR [AB]$/;

export function requiresCountedEuroColumn(lines: readonly Line[]) {
  return lines.some(l => amountDue.test(labelText(l)));
}

export function euroTableLayout(lines: readonly Line[], version = 18) {
  if (version >= 17 && lines.some(l => labelText(l) === "MULTIBUY SAVINGS")) return "multibuy";
  if (lines.some(l => labelText(l) === "PREZZO IVA")) return "italian";
  if (lines.some(l => labelText(l) === "MONTANT €")
    && lines.some(l => labelText(l) === "DESIGNATION")) return "french";
  if (version >= 14 && lines.some(l => labelText(l) === "OMSCHRIJVING")) return "dutch";
  if (version >= 14 && lines.some(l => labelText(l) === "OPERATION: VENTE")
    && lines.some(l => labelText(l) === "RESTE A PAYER")) return "departments";
  if (version >= 15 && lines.some(l => labelText(l) === "P.U.EUR QTE")) return "units";
  if (version >= 15 && lines.some(l => /^QTE X P\.U\.L? MONTANT TTC$/.test(labelText(l)))) return "taxCode";
  if (version >= 18 && lines.some(l => labelText(l) === "CB SANS CONTACT VX")
    && lines.some(l => /^NBRE DE LIGNES DE VENTE TICKET:/.test(labelText(l)))) return "vatCodes";
  if (version >= 18 && lines.some(l => labelText(l) === "TOTAL HORS AVANTAGES")
    && lines.some(l => labelText(l) === "RENDU (ESPECES)")) return "vatBalance";
}

// Only the existing German parser can read a lone SUMME. Other explicit
// totals must not be interpreted by its generic amount or tender fallback.
export function requiresTotalLayout(lines: readonly Line[], version = 18) {
  if (version >= 13 && euroTableLayout(lines, version)) return true;
  if (version >= 11 && requiresCountedEuroColumn(lines)) return true;
  const anchors = lines.filter(l => totalLabel.test(labelText(l)));
  return anchors.length > 1 || anchors.some(l => !/^SUMME\b/.test(labelText(l)));
}

// ML Kit can return a label and its amount as one line on the original
// and as separate lines on a thumbnail. Split only at a visible gap.
function previewParts(line: Line): Line[] {
  const words = line.elements.slice(0, -1);
  const last = line.elements.at(-1);
  const text = words.map(w => w.text).join(" ");
  if (!last?.bounds || !located(line) || !consistent(line) || !totalLabel.test(text.toUpperCase())
    || !money.test(last.text) || !words.every(w => w.bounds && w.bounds.right <= last.bounds!.left - height(line)
      && w.bounds.bottom > last.bounds!.top && w.bounds.top < last.bounds!.bottom)) return [line];
  const right = Math.max(...words.map(w => w.bounds!.right));
  if (right <= line.bounds.left || last.bounds.right > line.bounds.right) return [line];
  return [
    { ...line, text, bounds: { ...line.bounds, right }, elements: words },
    { ...last, elements: [] },
  ];
}

// A slanted tax breakdown can put the pre-tax amount opposite À PAYER.
// Withhold a competing price or a conflicting card payment. Never replace
// the printed total with a payment or a calculated value.
function conflictsWithPayable(lines: Located[], label: Located, amount: Located, minor: number) {
  if (lines.some(l => l !== amount && center(l) < center(amount)
    && center(amount) - center(l) < 1.5 * height(amount)
    && Math.abs(l.bounds.right - amount.bounds.right) < height(amount)
    && money.test(l.text.replace(/ ?€$/, " EUR")))) return true;

  const payments = lines.filter(l => center(l) > center(label)
    && center(l) - center(label) < 8 * height(label)
    && /^(?:CARTE|TITRES RESTAURANT)$/.test(labelText(l)));
  if (!payments.some(l => labelText(l) === "CARTE")) return false;
  if (new Set(payments.map(labelText)).size !== payments.length) return true;
  const seen = new Set<Located>();
  let sum = 0;
  for (const payment of payments) {
    const value = rightAmount(payment, lines);
    // Meal vouchers may be printed as deductions before a card balance.
    const text = labelText(payment) === "TITRES RESTAURANT" ? value?.text.replace(/^-/, "") : value?.text;
    if (!value || value === amount || seen.has(value) || !consistent(payment)
      || !text || !/^\d+[.,] ?\d{2}$/.test(text)) return true;
    seen.add(value);
    sum += Number(text.replace(/[., ]/g, ""));
  }
  return sum !== minor;
}

// A total hint never supplies a currency from locale or country metadata.
// Keep tax, subtotal, change and payment labels out of the candidate set.
export function readAndroidReceiptTotal(native: NativeReceiptOcrResult, mode: "review" | "preview" = "review") {
  const primary = primaryTotal(native, mode);
  if (primary || mode === "review") return primary;
  const match = paymentRows(native, true);
  if (!match) return receiptFooterHint(native)?.hint;
  const { name: label, price: amount, minor } = match.total;
  return { label, amount, minor, currency: match.currency, matchedEft: false };
}

// Some tills repeat the final total *below* the card row. The earlier
// TOTAL is a tax summary. Verify all three amounts before using the
// currency-bearing label. Never read a net or tax column as the total.
function receiptFooterHint(native: NativeReceiptOcrResult) {
  const lines = native.lines.filter(located);
  if (lines.length !== native.lines.length) return;
  const labels = lines.filter(l => /^(?:TOTA\(A\)L|TOTAL \(EURO?\))$/.test(labelText(l)));
  const label = labels[0];
  if (!label || labels.length !== 1 || !consistent(label) || center(label) < native.imageHeight * 0.3) return;
  const amount = rightAmount(label, lines);
  if (!amount || amount.bounds.left <= native.imageWidth / 2 || !/^\d{1,5}[.,]\d{2}$/.test(amount.text)
    || lines.some(l => l !== label && l !== amount && sameRow(label, l))) return;
  const minor = priceDigits(amount);
  if (!minor) return;
  const others = lines.filter(l => totalLabel.test(labelText(l)) || previewLabel.test(labelText(l))
    || frenchSummary.test(labelText(l)) || summaryLabel.test(labelText(l)));
  const strips = [{ name: label, price: amount }];
  if (labelText(label) === "TOTA(A)L") {
    // French/Dutch bilingual heading. A rounding, tender or refund
    // underneath can change the amount actually due.
    if (others.length || lines.some(l => center(l) > center(label) && l !== amount
      && /\d[.,]\s?\d|^(?:TOTA|ARRONDI|CASH|REFUND|BON VIDANGE)/i.test(l.text))) return;
    return { hint: { label, amount, minor, currency: undefined, matchedEft: false }, strips };
  }
  const summary = others[0];
  const cards = lines.filter(l => paymentLabel.test(labelText(l)));
  const card = cards[0];
  if (!summary || others.length !== 1 || labelText(summary) !== "TOTAL" || !card || cards.length !== 1
    || !consistent(summary) || !consistent(card) || center(summary) >= card.bounds.top
    || center(card) >= label.bounds.top || center(label) - center(summary) > 10 * height(label)) return;
  const paid = rightAmount(card, lines);
  if (!paid || paid === amount || paid.bounds.left <= native.imageWidth / 2
    || lines.some(l => l !== card && l !== paid && sameRow(l, paid)) || !/^\d{1,5}[.,]\d{2}$/.test(paid.text) || priceDigits(paid) !== minor
    || Math.abs(paid.bounds.right - amount.bounds.right) > height(amount)) return;
  const cells = lines.filter(l => l.bounds.left > summary.bounds.right && sameRow(summary, l))
    .sort((a, b) => a.bounds.left - b.bounds.left);
  const values = cells.flatMap(l => l.text.split(" "));
  if (values.length !== 3 || !values.every(v => /^\d{1,5}[.,]\d{2}$/.test(v))
    || cells.some((l, i) => !consistent(l) || (i > 0 && cells[i - 1]!.bounds.right >= l.bounds.left))
    || lines.some(l => center(l) > center(summary) && center(l) < center(label)
      && !cells.includes(l) && l !== card && l !== paid && l !== amount)) return;
  const [net, tax, gross] = values.map(v => Number(v.replace(/[.,]/, "")));
  if (!net || !tax || net + tax !== minor || gross !== minor) return;
  strips.push({ name: card, price: paid });
  return { hint: { label, amount, minor, currency: "EUR", matchedEft: false }, strips };
}

function primaryTotal(native: NativeReceiptOcrResult, mode: "review" | "preview") {
  const source = mode === "preview" ? native.lines.flatMap(previewParts) : native.lines;
  const lines = source.filter(located);
  const labels = source.filter(l => totalLabel.test(labelText(l))
    || (mode === "preview" && (previewLabel.test(labelText(l)) || frenchSummary.test(labelText(l)))));
  const label = labels[0];
  if (labels.length !== 1 || !label || !located(label) || !consistent(label) || center(label) < native.imageHeight * 0.3) return;
  const amount = rightAmount(label, lines);
  if (!amount || amount.bounds.left < native.imageWidth / 2) return;
  const french = frenchSummary.test(labelText(label));
  if (french && (
    Math.abs(center(amount) - center(label)) > Math.min(height(amount), height(label)) * 0.45
    || lines.some(l => l !== label && l.bounds.right < amount.bounds.left && sameRow(l, amount)
      && !/^\d+ ARTICLE(?:S|\(S\))$/.test(labelText(l))))) return;
  const text = amount.text.trim();
  const parsed = money.exec(mode === "preview" ? text.replace(/ ?€$/, " EUR") : text);
  if (!parsed || (parsed[1] && parsed[4])) return;
  const minor = Number(parsed[2] + parsed[3]!);
  if (!minor) return;
  if (mode === "preview" && (french || /^A PAYER:?$/.test(labelText(label)))
    && conflictsWithPayable(lines, label, amount, minor)) return;
  const marker = parsed[1] ?? parsed[4];
  const currency = marker === "€" ? "EUR" : marker === "£" ? "GBP" : marker;
  const between = lines.filter(l => l.bounds.left >= label.bounds.right && l.bounds.right <= amount.bounds.left
    && sameRow(l, label));
  if (between.length > 1 || between.some(l => !/^(?:EUR|€|PLN|SEK|DKK)$/i.test(l.text))) return;
  const named = labelText(label).match(/ (EUR|€|PLN):?$/)?.[1]
    ?? (/ \(EUR\):?$/.test(labelText(label)) ? "EUR" : undefined);
  const symbols = [currency, named, between[0]?.text.toUpperCase()]
    .filter((code): code is string => !!code)
    .map(code => code === "€" || code === "E" ? "EUR" : code);
  if (new Set(symbols).size > 1) return;
  // A legible-looking amount due can lose a leading digit. Require a
  // separate matching electronic payment. Never use cash or change.
  if (amountDue.test(labelText(label))) {
    const payments = lines.filter(l => center(l) > center(label)
      && /^(?:CB EMV|CB SANS CONTACT|TRD EDENRED)$/.test(labelText(l)));
    const payment = payments[0];
    const value = payment && rightAmount(payment, lines);
    if (payments.length !== 1 || !payment || !consistent(payment) || !value || value === amount
      || center(value) <= center(amount) || !/^\d{1,5}[.,]\d{2} EUR$/.test(text) || value.text !== text) return;
  }
  const eft = lines.filter(l => labelText(l) === "EFT" && center(l) > center(label));
  const paid = eft.length === 1 ? rightAmount(eft[0]!, lines) : undefined;
  const payment = paid && euroPrice.exec(paid.text);
  const matchedEft = paid !== amount && !!payment && Number(payment[1] + payment[2]!) === minor;
  // A lone OCR "E" is not a euro sign. Require independent explicit evidence.
  if ((marker === "E" || (currency === "EUR" && eft.length)) && !matchedEft) return;
  return { label, amount, minor, currency: symbols[0], matchedEft };
}

// A larger image can separate a single VAT heading into two words.
// Use the first box as the boundary without moving the original geometry.
function splitVatHeading(lines: Located[], total: Located) {
  const words = lines.filter(l => labelText(l) === "ANALYSIS" && center(l) > center(total));
  const word = words[0];
  if (words.length !== 1 || !word) return [];
  const left = lines.filter(l => sameRow(l, word) && l !== word);
  const vat = left[0];
  if (left.length !== 1 || !vat || labelText(vat) !== "VAT" || vat.bounds.right >= word.bounds.left
    || word.bounds.left - vat.bounds.right > 2 * height(vat)) return [];
  return [center(vat) < center(word) ? vat : word];
}

// Only a complete, explicitly euro-denominated item block can enter the
// existing guarded column parser. The payment is corroboration, never a row.
export function euroTotalColumn(native: NativeReceiptOcrResult, allowSplitHeading = false) {
  const total = readAndroidReceiptTotal(native);
  if (!total || total.currency !== "EUR" || !total.matchedEft || !/^TOTAL:?$/.test(labelText(total.label))) return;
  const lines = native.lines.filter(located);
  if (lines.length !== native.lines.length || !lines.every(consistent)
    || !/^[€E]\d{1,5}[.,]\d{2}$/.test(total.amount.text)
    || lines.some(l => /[$£]|\b(?:USD|GBP|PLN|SEK|DKK|CHF|CAD|AUD)\b/i.test(l.text))) return;
  const headers = lines.filter(l => /^VAT: [A-Z0-9]+$/i.test(l.text) && center(l) < center(total.label));
  const analysis = lines.filter(l => labelText(l) === "VAT ANALYSIS");
  const split = allowSplitHeading && total.amount.text.startsWith("€") && !analysis.length;
  if (split) analysis.push(...splitVatHeading(lines, total.label));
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
  if (split && charges.length && body.length === charges.length * 2 + 1) {
    // A horizontal divider can yield one tiny sideways glyph above the
    // first item. Never remove digits, money or anything within the rows.
    const first = Math.min(...charges.map(l => l.bounds.top));
    const smallest = Math.min(...charges.map(height));
    const candidate = body.find(l => l.bounds.bottom < first);
    const [a, b] = candidate?.corners ?? [];
    if (candidate && candidate.text === "i" && candidate.elements.length === 1
      && candidate.bounds.top > headers[0]!.bounds.bottom && height(candidate) < smallest / 4
      && candidate.bounds.right - candidate.bounds.left > height(candidate) * 2
      && a && b && Math.abs(a.y - b.y) > 2 * Math.abs(a.x - b.x)
      && body.every(l => l === candidate || l.bounds.top > candidate.bounds.bottom)) {
      body.splice(body.indexOf(candidate), 1);
    }
  }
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

const itemPrice = /^(€|£|\$)?(\d{1,5})[.,] ?(\d{2})(?: [AB])?$/i;
const taggedPrice = /^\d{1,5}[.,] ?\d{2} [AB]$/i;

export function priceDigits(line: Located) {
  const match = itemPrice.exec(line.text);
  if (!match || !consistent(line)) return;
  if (/[.,] /.test(line.text)) {
    const i = line.elements.findIndex(e => /[.,]$/.test(e.text));
    const a = line.elements[i]?.bounds;
    const b = line.elements[i + 1]?.bounds;
    if (!a || !b || a.left < line.bounds.left || b.right > line.bounds.right
      || a.top < line.bounds.top || b.top < line.bounds.top || a.bottom > line.bounds.bottom || b.bottom > line.bounds.bottom
      || b.left < a.right || b.left - a.right > height(line) / 2
      || a.bottom <= b.top || b.bottom <= a.top) return;
  }
  return Number(match[2] + match[3]!);
}

// Project the label baseline only for comparing rows. Never move a source box.
export function alignedPrice(name: Located, price: Located) {
  const scale = Math.min(height(name), height(price));
  const [a, b] = name.corners ?? [];
  const slope = a && b && b.x > a.x ? (b.y - a.y) / (b.x - a.x) : 0;
  const dx = (price.bounds.left + price.bounds.right - name.bounds.left - name.bounds.right) / 2;
  const shift = slope * dx;
  return Math.abs(shift) <= scale * 0.75
    && Math.abs(center(price) - center(name) - shift) < scale * 0.5;
}

type GuidePair = {
  name: Located;
  price: Located;
  minor: number;
  // Unreconciled photo evidence never changes minor or supplies an adjustment.
  quantity?: { calculation: Located; possibleReduction?: { name: Located; price: Located } };
  adjustment?: { name: Located; price: Located; minor: number };
};

const promotion = /^(?:APP PREIS \/ RABATT|LIDL PLUS[ -]RABATT|PREISVORTEIL|ALENNUS ([1-9]\d?)%)$/;
const signedCharge = /^-?\d{1,5}[.,]\d{2}(?: [AB]W?)?$/i;

// Only a single, separately printed reduction may reduce a guide amount.
// Keep both original boxes. Never infer an amount from a percentage.
function discountedPair(item: GuidePair, name: Located, price: Located, minor: number): GuidePair | undefined {
  // Even an exact sum can include a summary row instead of a product.
  if (/\b(?:subtotal|subtotale|total|totale|zwischensumme|summe|pfand|deposit|leergut|tax|vat|iva|mwst|steuer|coupon|bonus|savings|rabatt|discount)\b/i.test(item.name.text)) return;
  const discount = -minor;
  if (discount <= 0 || discount >= item.minor || item.adjustment
    || center(name) <= center(item.name) || center(price) <= center(item.price)
    || center(name) - center(item.name) > 1.8 * Math.max(height(name), height(item.name))) return;
  const percent = promotion.exec(labelText(name))?.[1];
  if (percent && Math.abs(item.minor * Number(percent) - discount * 100) >= 50) return;
  return { ...item, minor: item.minor - discount, adjustment: { name, price, minor } };
}

// These layouts put the negative adjustment immediately under the product.
// A basket total, an intervening label or two stacked reductions cannot
// establish which product received the saving.
function promotionRows(lines: Located[], width: number, total: NonNullable<ReturnType<typeof readAndroidReceiptTotal>>) {
  const before = lines.filter(l => center(l) < total.label.bounds.top && l !== total.amount);
  const headers = before.filter(l => l.bounds.left > width / 2 && labelText(l) === "EUR");
  if (headers.length !== 1 || !before.some(l => promotion.test(labelText(l)))
    || (total.currency && total.currency !== "EUR")) return [];
  const tenders = lines.filter(l => center(l) > center(total.label)
    && /^(?:EC-CASH|KARTE|KREDITKARTE|KORTTIMAKSU)$/.test(labelText(l)));
  const payment = tenders.length === 1 && rightAmount(tenders[0]!, lines);
  if (!payment || payment === total.amount || !/^€?\d+[.,] ?\d{2}$/.test(payment.text) || priceDigits(payment) !== total.minor) return [];
  const body = before.filter(l => center(l) > center(headers[0]!)).sort((a, b) => center(a) - center(b));
  const names = body.filter(l => l.bounds.left < width / 2);
  const column = body.filter(l => l.bounds.left > width / 2 && /\d/.test(l.text));
  const amounts: number[] = [];
  for (const charge of column) {
    if (!signedCharge.test(charge.text) || !consistent(charge)) return [];
    amounts.push(Number(charge.text.split(" ")[0]!.replace(/[.,]/, "")));
  }
  if (amounts.reduce((sum, n) => sum + n, 0) !== total.minor) return [];
  const aligned = (charge: Located) => names.filter(n => n.bounds.right < charge.bounds.left && sameRow(n, charge));
  const matches: GuidePair[] = [];
  for (const [i, price] of column.entries()) {
    if (i === 0 || amounts[i]! >= 0 || (amounts[i + 1] ?? 0) < 0) continue;
    const gross = column[i - 1]!;
    const products = aligned(gross);
    const labels = aligned(price);
    const name = products[0], label = labels[0];
    if (!name || !label || products.length !== 1 || labels.length !== 1
      || names.indexOf(label) !== names.indexOf(name) + 1 || !consistent(name) || !consistent(label)
      || !promotion.test(labelText(label)) || promotion.test(labelText(name))
      || !/^\p{L}/u.test(name.text) || /\d[.,]\d|%/.test(name.text)
      || rightAmount(name, body) !== gross || rightAmount(label, body) !== price
      || Math.abs(price.bounds.left - gross.bounds.left) > height(gross)) continue;
    const pair = discountedPair({ name, price: gross, minor: amounts[i - 1]! }, label, price, amounts[i]!);
    if (pair) matches.push(pair);
  }
  return matches;
}

type SavingsRow = { name: Located; price: Located; minor: number };

// Read-only evidence. A basket saving must never be allocated to the last
// product or appended to the item list as another negative charge.
export function readAndroidSavings(native: NativeReceiptOcrResult) {
  const lines = native.lines.filter(located);
  if (lines.length !== native.lines.length) return;
  if (lines.some(l => /[$£]|\b(?:USD|GBP|PLN|SEK|DKK|CHF|CAD|AUD)\b/i.test(l.text))) return;
  const ordered = [...lines].sort((a, b) => center(a) - center(b));
  function row(pattern: RegExp): SavingsRow | undefined {
    const labels = ordered.filter(l => pattern.test(labelText(l)));
    const name = labels[0];
    if (!name || labels.length !== 1 || !consistent(name)) return;
    const price = rightAmount(name, ordered);
    if (!price || price.bounds.left <= native.imageWidth / 2 || !/^(?:EUR)?-?\d{1,5}[.,]\d{2}$/.test(price.text)) return;
    return { name, price, minor: Number(price.text.replace(/^EUR/, "").replace(/[.,]/, "")) };
  }

  const savings = row(/^TOTAL SAVINGS$/);
  if (savings) {
    const heading = ordered.filter(l => labelText(l) === "MULTIBUY SAVINGS");
    const gross = row(/^TOTAL$/);
    const paid = row(/^TOTAL TO PAY$/);
    const card = row(/^DEBIT MASTERCARD$/);
    if (!gross || !paid || !card || !gross.price.text.startsWith("EUR")
      || heading.length !== 1 || center(heading[0]!) <= center(gross.name) || center(heading[0]!) >= center(savings.name)
      || new Set([gross.price, savings.price, paid.price, card.price]).size !== 4
      || savings.minor >= 0 || paid.minor <= 0 || gross.minor + savings.minor !== paid.minor
      || card.minor !== paid.minor || center(savings.name) >= center(paid.name)
      || [gross, savings, card].some(r => Math.abs(r.price.bounds.right - paid.price.bounds.right) > height(paid.price))
      || center(paid.name) >= center(card.name)) return;
    const details = ordered.filter(l => center(l) > center(savings.price) && center(l) < center(paid.price)
      && l.bounds.left > native.imageWidth / 2 && /\d/.test(l.text));
    if (details.length && (details.some(l => !consistent(l) || !/^-\d{1,5}[.,]\d{2}$/.test(l.text))
      || details.reduce((sum, l) => sum + Number(l.text.replace(/[.,]/, "")), 0) !== savings.minor)) return;
    return { kind: "basket" as const, gross, reductions: [savings], paidMinor: paid.minor, paid };
  }

  const summary = row(/^GESAMTER PREISVORTEIL$/);
  if (!summary || summary.minor <= 0) return;
  const total = row(/^ZU ZAHLEN$/);
  const card = row(/^KREDITKARTE$/);
  const headers = ordered.filter(l => labelText(l) === "EUR" && l.bounds.left > native.imageWidth / 2);
  if (!total || !card || headers.length !== 1 || total.minor <= 0 || total.minor !== card.minor
    || card.price === total.price || center(total.name) >= center(card.name) || center(card.name) >= center(summary.name)) return;
  const body = ordered.filter(l => center(l) > center(headers[0]!) && center(l) < total.name.bounds.top);
  const column = body.filter(l => l.bounds.right > headers[0]!.bounds.left && /\d/.test(l.text));
  if (body.some(l => /^[-−]/.test(l.text) && !column.includes(l))) return;
  const amounts: number[] = [];
  for (const l of column) {
    if (!consistent(l)) return;
    // OCR can group a word in the margin with a tagged charge. Only
    // use its separate price token for reconciliation, never for a link.
    const [prefix, amount, tag] = l.elements;
    if (signedCharge.test(l.text)) {
      amounts.push(Number(l.text.split(" ")[0]!.replace(/[.,]/, "")));
    } else if (l.elements.length === 3 && prefix?.bounds && amount?.bounds && tag?.bounds
      && /^\p{L}+$/u.test(prefix.text) && /^\d{1,5}[.,]\d{2}$/.test(amount.text) && /^[AB]$/.test(tag.text)
      && prefix.bounds.right < amount.bounds.left && amount.bounds.right < tag.bounds.left
      && Math.abs(amount.bounds.left - headers[0]!.bounds.left) < height(l)) {
      amounts.push(Number(amount.text.replace(/[.,]/, "")));
    } else return;
  }
  if (amounts.reduce((sum, n) => sum + n, 0) !== total.minor
    || amounts.reduce((sum, n) => sum + Math.min(n, 0), 0) !== -summary.minor) return;

  const left = body.filter(l => l.bounds.left < native.imageWidth / 2);
  const names = column.map(price => left.filter(name => sameRow(name, price) && name.bounds.right < price.bounds.left));
  const stacks = [];
  for (let i = 0; i + 2 < column.length; i++) {
    if (amounts[i]! <= 0 || amounts[i + 1]! >= 0 || amounts[i + 2]! >= 0 || (amounts[i + 3] ?? 0) < 0) continue;
    const candidates = names.slice(i, i + 3);
    if (candidates.some(labels => labels.length !== 1)) continue;
    const group = candidates.map((labels, offset) => ({
      name: labels[0]!, price: column[i + offset]!, minor: amounts[i + offset]!,
    }));
    if (group.some(({ name, price }) => !consistent(name) || rightAmount(name, body) !== price || !signedCharge.test(price.text))) continue;
    const [gross, first, second] = group;
    if (!gross || !first || !second || !/^\p{L}/u.test(gross.name.text)
      || /[€%]|\d[.,]\d/.test(gross.name.text) || !/^\d+[.,]\d{2} [AB]$/i.test(gross.price.text)
      || [first, second].some(r => Math.abs(r.price.bounds.left - gross.price.bounds.left) > height(gross.price))
      || labelText(first.name) !== "PREISVORTEIL"
      || labelText(second.name) !== "LIDL PLUS RABATT" || second.name.bounds.left <= first.name.bounds.left
      || left.indexOf(first.name) !== left.indexOf(gross.name) + 1
      || left.indexOf(second.name) !== left.indexOf(first.name) + 1
      || center(second.name) - center(first.name) > 1.8 * height(first.name)
      || !discountedPair(gross, first.name, first.price, first.minor)) continue;
    const paidMinor = gross.minor + first.minor + second.minor;
    if (paidMinor > 0) stacks.push({ kind: "stack" as const, gross, reductions: [first, second], paidMinor });
  }
  return stacks.length === 1 ? stacks[0] : undefined;
}

// Some tills print a tightly spaced list between a header and a total.
// Use ordering only when every row also has a unique geometric match.
// This path is for manual comparison only. It never creates a draft.
function orderedGuideRows(lines: Located[], width: number, total: NonNullable<ReturnType<typeof readAndroidReceiptTotal>>) {
  const italian = labelText(total.label) === "TOTALE COMPLESSIVO";
  if (!italian && !(labelText(total.label) === "TOTAL:" && total.amount.text.startsWith("€"))) return;
  const before = lines.filter(l => center(l) < total.label.bounds.top && l !== total.amount);
  const headers = before.filter(l => italian ? labelText(l) === "PREZZO" : /^TEL: [\d ]+$/i.test(l.text));
  const header = headers[0];
  if (!header || headers.length !== 1) return;
  if (italian) {
    const titles = before.filter(l => sameRow(header, l)).sort((a, b) => a.bounds.left - b.bounds.left);
    if (titles.map(labelText).join(" ") !== "DESCRIZIONE IVA PREZZO") return;
    const paid = lines.filter(l => labelText(l) === "TOTALE PAGATO" && center(l) > center(total.label));
    const payment = paid.length === 1 && rightAmount(paid[0]!, lines);
    if (!payment || !/^\d+[,.]\d{2}$/.test(payment.text) || priceDigits(payment) !== total.minor) return;
  } else if (!lines.some(l => labelText(l) === "VAT ANALYSIS" && center(l) > center(total.label))) return;

  const body = before.filter(l => center(l) > center(header)).sort((a, b) => center(a) - center(b));
  const names = body.filter(l => l.bounds.left < width / 2);
  const prices = body.filter(l => l.bounds.left > width / 2
    && (italian ? /^-?\d{1,5},\d{2}$/.test(l.text) : euroPrice.test(l.text)));
  if (names.length !== prices.length || prices.length < 2 || !body.every(consistent)) return;
  const edge = Math.max(...prices.map(l => l.bounds.right));
  const other = body.filter(l => !names.includes(l) && !prices.includes(l));
  if (other.some(l => !italian || !(l.text === "*VI" || (l.bounds.left > edge
    && height(l) > 4 * (l.bounds.right - l.bounds.left) && !/\d[.,]\d/.test(l.text))))) return;
  const pairs: GuidePair[] = [];
  let sum = 0;
  for (const [i, price] of prices.entries()) {
    const name = names[i]!;
    const gap = Math.abs(center(name) - center(price));
    if (gap > Math.min(height(name), height(price)) * 0.55 || edge - price.bounds.right > height(price)
      || name.bounds.right >= price.bounds.left
      || prices.some(p => p !== price && Math.abs(center(p) - center(name)) <= gap)
      || names.some(n => n !== name && Math.abs(center(n) - center(price)) <= gap)
      || !/\p{L}/u.test(name.text) || /[€£$%]|\d[.,]\d|\b(?:subtotal|total|coupon|deposit|refund|voucher|savings)\b/i.test(name.text)) return;
    const minor = Number(price.text.replace(/[€.,]/g, ""));
    sum += minor;
    if (italian && labelText(name) === "SCONTO ARTICOLO") {
      const item = pairs.pop();
      const net = item && discountedPair(item, name, price, minor);
      if (!net) return;
      pairs.push(net);
    } else {
      if (minor <= 0 || /\b(?:sconto|discount)\b/i.test(name.text)) return;
      pairs.push({ name, price, minor });
    }
  }
  return sum === total.minor ? pairs : undefined;
}

// Some tills put the line price beside an indented count × unit price.
// Require repeated calculations, each bounded by separate printed rows.
// Only manual recovery uses these strips. Never reconstruct a draft here.
function quantityPhotoRows(body: Located[], header: Located, width: number) {
  const result: GuidePair[] = [];
  const left = body.filter(l => l.bounds.left < width / 2);
  const right = body.filter(l => l.bounds.left >= width / 2);
  const singlePrice = (label: Located) => {
    const matches = right.filter(l => sameRow(label, l));
    const price = matches[0];
    if (matches.length !== 1 || !price || !consistent(price) || price.bounds.left <= label.bounds.right
      || Math.abs(price.bounds.left - header.bounds.left) >= height(price) * 2
      || left.some(l => l !== label && sameRow(l, price))) return;
    return price;
  };
  for (const [i, calculation] of left.entries()) {
    const parts = /^([2-9]|[1-9]\d) [xX] (\d{1,4})[.,](\d{2})$/.exec(calculation.text);
    const name = left[i - 1], following = left[i + 1];
    if (!parts || !name || !following || !consistent(name) || !consistent(calculation)
      || !/^\p{L}/u.test(name.text) || /[€£$%]|\d[.,]\d|pfand|rabatt|bonus|storno|vorteil|ersparnis|coupon|deposit|discount|total|summe|leergut|savings|steuer|mwst|gutschein|\b(?:tax|vat|cash|card|eur)\b/i.test(name.text)
      || calculation.bounds.left - name.bounds.left > 2 * height(name)
      || calculation.bounds.left <= name.bounds.left || calculation.bounds.right >= width / 2
      || center(calculation) - center(name) > 1.6 * height(calculation)
      || body.some(l => l !== name && sameRow(name, l))) continue;
    const price = singlePrice(calculation);
    const minor = Number(parts[1]) * Number(parts[2] + parts[3]!);
    if (!price || !minor || !taggedPrice.test(price.text) || priceDigits(price) !== minor
      || !alignedPrice(calculation, price) || name.bounds.right >= price.bounds.left) continue;
    const discount = labelText(following) === "MENGENVORTEIL";
    const next = discount ? left[i + 2] : following;
    if (!next || !consistent(next) || !/^\p{L}/u.test(next.text) || /rabatt|vorteil|ersparnis|coupon|bonus|discount/i.test(next.text)
      || Math.abs(next.bounds.left - name.bounds.left) > height(name)
      || center(next) - center(following) > 1.6 * height(following)
      || center(following) - center(calculation) > 1.6 * height(calculation)) continue;
    const nextPrice = singlePrice(next);
    if (!nextPrice || !taggedPrice.test(nextPrice.text) || !priceDigits(nextPrice)
      || Math.abs(nextPrice.bounds.right - price.bounds.right) > height(price)) continue;
    const charges = right.filter(l => center(l) > center(name) && center(l) < center(nextPrice));
    if (charges.length !== (discount ? 2 : 1) || charges[0] !== price) continue;
    const item = { name, price, minor };
    if (!discount) {
      result.push({ ...item, quantity: { calculation } });
      continue;
    }
    const reduction = singlePrice(following);
    if (!consistent(following) || !reduction || charges[1] !== reduction
      || Math.abs(following.bounds.left - calculation.bounds.left) > height(calculation)
      || !/^-\d{1,5}[.,]\d{2}$/.test(reduction.text)) continue;
    const saving = Number(reduction.text.slice(1).replace(/[.,]/, ""));
    if (saving > 0 && saving < minor) {
      result.push({ ...item, quantity: { calculation, possibleReduction: { name: following, price: reduction } } });
    }
  }
  return result.length >= 3 ? result : [];
}

// A cut-off receipt can still have a clear column of item prices. This
// path only locates photo strips for manual entry, never draft charges.
function incompleteRows(native: NativeReceiptOcrResult, lines: Located[]) {
  if (lines.length !== native.lines.length || lines.some(l => totalLabel.test(labelText(l))
    || previewLabel.test(labelText(l)) || /£|\b(?:USD|GBP|PLN|SEK|DKK|CHF|CAD|AUD)\b/i.test(l.text)
    || (l.text.includes("$") && !/^\$[A-Z]{2,} [^$]+$/.test(l.text)))) return [];
  const headers = lines.filter(l => /^(?:PREIS )?EUR$/.test(labelText(l)) && l.bounds.left > native.imageWidth / 2);
  const header = headers[0];
  if (!header || headers.length !== 1 || !consistent(header)) return [];
  const below = lines.filter(l => center(l) > center(header)).sort((a, b) => center(a) - center(b));
  const stop = below.findIndex(l => /^(?:SU[MNW]{1,2}E{1,2}|[TIL]OTAL|ZU ZAHLEN|GESAMT|ZA PLACILO|POSTEN|KARTENZAHLUNG|KREDITKARTE|STEUER|MWST|VAT|NETTO|BRUTTO|CASH|BAR|RUCKGELD)\b/i.test(labelText(l)));
  const body = stop < 0 ? below : below.slice(0, stop);
  const quantities = quantityPhotoRows(body, header, native.imageWidth);
  // A dollar-like letter in a product name must never enable ordinary rows.
  if (lines.some(l => l.text.includes("$"))) return quantities;
  const pairs = pairColumns(body, native.imageWidth, undefined, "partial").filter(({ name, price }) =>
    taggedPrice.test(price.text) && Math.abs(price.bounds.left - header.bounds.left) < height(price) * 2
    && !promotion.test(labelText(name)) && !/pfand|leergut|rabatt|storno|preisänderung|neuer preis|coupon|bonus|sparen/i.test(name.text)
    && !body.some(l => center(l) > center(price) && center(l) - center(price) < height(price) * 2
      && (promotion.test(labelText(l)) || /^[-−]\s*\d/.test(l.text) || /preisänderung|rabatt|storno|preisvorteil/i.test(l.text))));
  // Each hint must belong to a run of three or more independent rows.
  const result: GuidePair[] = [];
  let start = 0;
  for (let i = 1; i <= pairs.length; i++) {
    const prev = pairs[i - 1]!, next = pairs[i];
    if (next) {
      const scale = Math.min(height(prev.price), height(next.price));
      const gap = center(next.price) - center(prev.price);
      if (gap > scale * 0.6 && gap < scale * 2
        && !body.some(l => center(l) > center(prev.price) + scale * 0.4
          && center(l) < center(next.price) - scale * 0.4 && l !== prev.name && l !== next.name)
        && Math.abs(prev.price.bounds.right - next.price.bounds.right) < scale
        && Math.abs(prev.name.bounds.left - next.name.bounds.left) < scale
        && Math.abs(gap - (center(next.name) - center(prev.name))) < scale * 0.4) continue;
    }
    if (i - start >= 3) result.push(...pairs.slice(start, i));
    start = i;
  }
  return [...result, ...quantities].sort((a, b) => center(a.name) - center(b.name));
}

// Exclude non-product labels before pairing, even when they have a perfectly
// aligned amount. A package size in a name is not a multiplication row.
export function nonProductLabel(line: Located) {
  const raw = labelText(line);
  const text = raw.replace(/^(?:1|\d{4,6}) /, "");
  const taxOrSummary = /^(?:TAX(?:ABLE)?|TVA|IVA|PDV|MWST|BTW|NETTO|BRUTTO|TOTAL|TOTAAL|SUBTOTAL|SUBTOTAAL|SUMME|ZA PLATITI|A PAYER|MONTANT|AMOUNT DUE|BALANCE|INCL\.HEF\.SUP)\b/;
  const payment = /^(?:CARTE|CB|ESPECES|RENDU|BANKPAS|CARD|DEBIT|CREDIT|CASH|CHANGE|PAYMENT|TENDER|PAID|TRD|VISA|MASTERCARD|KARTENZAHLUNG|RUCKGELD|BETAALD)\b/;
  const adjustment = /^(?:SAVINGS|DEPOSIT|KORTING|POPUST|REMISE|REDUCTION|VOUCHER|BONUS|FIDELITE|UW VOORDEEL)\b/;
  return taxOrSummary.test(text) || payment.test(text) || adjustment.test(text)
    || isKilogramCalculation(line) || /^(?:UNIT PRICE|PRICE PER|PRIX UNITAIRE|KG|LB|STK|QTY|QUANTITY|QUANTITE)\b/.test(text)
    || /^(?:\d+(?:[.,]\d+)?\s*(?:KG|G|LB|STK)?\s*[X×*@](?:\s|\d|$)|[X×*@]\s*\d)/.test(raw)
    || /\/\s*LB\b/.test(text);
}

// The suffix is evidence only inside a repeated, bounded price column.
// These matches never participate in draft reconstruction.
function taggedGuideRows(lines: Located[], width: number) {
  const ends = lines.filter(l => /^(?:MONTANT DU|ZA PLATITI|SUBTOTAL|TOTAAL)$/.test(labelText(l)));
  const end = ends[0];
  if (!end || ends.length !== 1 || !consistent(end) || end.bounds.left >= width / 2) return [];
  const sum = rightAmount(end, lines);
  if (!sum || sum.bounds.left <= width / 2 || !/^\d{1,5}[.,]\d{2}(?: EUR)?$/.test(sum.text)) return [];
  const limit = Number(sum.text.replace(/ EUR$/, "").replace(/[.,]/, ""));
  if (!limit) return [];
  const body = lines.filter(l => l !== sum && center(l) < end.bounds.top);
  if (body.some(l => totalLabel.test(labelText(l)) || previewLabel.test(labelText(l))
    || /^(?:SUBTOTAAL|AMOUNT DUE|BALANCE|TOTAL HT|NET A PAYER)$/.test(labelText(l)))) return [];
  const inlineEuro = labelText(end) === "MONTANT DU";
  const headers = body.filter(l => l.bounds.left > width / 2 && /^(?:€|EUR|GBP)$/.test(labelText(l)));
  const header = headers[0];
  if (inlineEuro) {
    if (!sum.text.endsWith(" EUR") || headers.length) return [];
  } else if (!header || headers.length !== 1 || !consistent(header)) return [];
  const pounds = header && labelText(header) === "GBP";
  if (lines.some(l => /\$|\b(?:USD|CHF|DKK|SEK|PLN|CAD|AUD)\b/.test(labelText(l))
    || (pounds ? /€|\bEUR\b/.test(labelText(l)) : /£|\bGBP\b/.test(labelText(l))))) return [];
  const items = header ? body.filter(l => center(l) > center(header)) : body;
  const prices = inlineEuro ? euroTaggedPrice : /^(\d{1,5})[.,](\d{2}) [ABC]$/;
  const pairs = pairColumns(items, width, limit, "partial", prices).filter(({ name, price }) =>
    !items.some(l => l !== price && l !== name && center(l) > center(price)
      && center(l) - center(price) < 1.8 * height(price)
      && (/^[-−]|\d[.,]\d{2}-/.test(l.text) || /\b(?:POPUST|KORTING|REMISE|RABATT|DISCOUNT|COUPON|REDUCTION)\b/.test(labelText(l)))));
  if (pairs.length < 3 || pairs.reduce((sum, p) => sum + p.minor, 0) > limit) return [];
  const edge = Math.max(...pairs.map(p => p.price.bounds.right));
  return pairs.every(p => edge - p.price.bounds.right < 1.5 * height(p.price)) ? pairs : [];
}

// Partial matches are read-only. Require independent, reciprocal geometry
// for each pair. A balanced sum cannot resolve a tie.
export function readAndroidItemPairs(native: NativeReceiptOcrResult, mode: "preview" | "recovery" = "preview") {
  // Payment-backed display hints cannot change product-row ownership.
  const total = primaryTotal(native, "preview");
  const lines = native.lines.filter(located);
  const tagged = () => mode === "recovery" && lines.length === native.lines.length ? taggedGuideRows(lines, native.imageWidth) : [];
  if (!total || frenchSummary.test(labelText(total.label))) {
    const hints = total ? [] : incompleteRows(native, lines);
    return withPriceWarnings(hints.length ? hints : tagged(), lines, native.imageWidth);
  }
  const ordered = lines.length === native.lines.length ? orderedGuideRows(lines, native.imageWidth, total) : undefined;
  const body = lines.filter(l => center(l) < total.label.bounds.top && l !== total.amount);
  // An extra preview label alone cannot distinguish purchases from a tax
  // table. Require complete coverage before using those additional layouts.
  if (!ordered && !readAndroidReceiptTotal(native)) return [];
  const pairs: GuidePair[] = ordered ?? [];
  if (!ordered) {
    const adjustments = lines.length === native.lines.length ? promotionRows(lines, native.imageWidth, total) : [];
    pairs.push(...adjustments);
    for (const pair of pairColumns(body, native.imageWidth, total.minor, "partial")) {
      if (promotion.test(labelText(pair.name)) || adjustments.some(p => p.name === pair.name || p.price === pair.price)) continue;
      // Suppress a possible gross price even when we cannot safely attach
      // the following reduction (for instance, a stack of promotions).
      const uncertain = body.some(l => center(l) > center(pair.price)
        && center(l) - center(pair.price) <= 1.8 * height(pair.price)
        && ((l.bounds.left > native.imageWidth / 2 && /^[-−]\s*\d/.test(l.text)) || promotion.test(labelText(l))));
      if (!uncertain) pairs.push(pair);
    }
    pairs.sort((a, b) => center(a.name) - center(b.name));
  }
  return withPriceWarnings(pairs.length ? pairs : tagged(), body, native.imageWidth);
}

function withPriceWarnings(pairs: GuidePair[], body: Located[], width: number) {
  // Multiple unreadable cents in the same part of a column can also
  // affect plausible-looking neighbours. This flag is for display only.
  const damaged = body.filter(l => l.bounds.left > width / 2
    && /^-?\d{1,5}[.,] ?\d[^\d\s.,%€] \*?[AB]$/i.test(l.text.trim()));
  return pairs.map(pair => {
    const price = pair.price;
    const nearby = damaged.filter(l => Math.abs(l.bounds.left - price.bounds.left) < height(price)
      && Math.abs(center(l) - center(price)) <= 4 * height(price));
    // Duplicate detections on one printed row must not trigger the warning.
    const unclearPrice = nearby.length >= 2 && Math.min(...nearby.map(l => l.bounds.bottom))
      <= Math.max(...nearby.map(l => l.bounds.top));
    return { ...pair, unclearPrice };
  });
}

// Complete blocks have an independent ordering check across every label
// and charge. For fragments we also require agreement without projection.
function pairColumns(body: Located[], width: number, totalMinor: number | undefined, mode: "partial" | "complete", tags?: RegExp) {
  const product = tags ? /^(?:(?:1|\d{4,6}) )?\p{L}/u
    : totalMinor === undefined ? /^(?:\d{4,6} )?\p{L}/u : /^\p{L}/u;
  const amount = (line: Located) => {
    if (!tags) return priceDigits(line);
    const match = tags.exec(line.text);
    return match && alignedTokens(line) ? Number(match[1] + match[2]!) : undefined;
  };
  const prices = body.flatMap(price => {
    const minor = amount(price);
    if (price.bounds.left <= width / 2 || !minor || (totalMinor !== undefined && minor >= totalMinor)) return [];
    return [{ price, minor }];
  });
  const left = body.filter(l => l.bounds.left < width / 2 && /\p{L}/u.test(l.text));
  const pairs = prices.flatMap(({ price, minor }) => {
    const names = left.filter(l => l.bounds.right < price.bounds.left && alignedPrice(l, price));
    const name = names[0];
    if (names.length !== 1 || !name || !consistent(name) || (mode === "partial" && nonProductLabel(name))
      || (tags && body.some(l => l !== name && l !== price && sameRow(l, price)))
      || !product.test(name.text)
      || /[€£$%\[\]]|\d[.,]\d|\b(?:discount|rabatt|pfand|coupon|vat|tax|subtotal|total|summe|change|cash|card|eft|preisvorteil|posten|eur)\b/i.test(name.text)) return [];
    // A projected match can slip one row on a small, slanted image.
    // Reject it if the original boxes disagree or expose a second amount.
    if (mode === "partial" && !sameRow(name, price)) return [];
    const amounts = body.filter(l => l.bounds.left > name.bounds.right && /\d/.test(l.text)
      && (alignedPrice(name, l) || (mode === "partial" && sameRow(name, l))));
    if (amounts.length !== 1 || amounts[0] !== price) return [];
    return [{ name, price, minor }];
  });
  return pairs.filter(({ price }) => pairs.some(other => other.price !== price
    && Math.abs(other.price.bounds.right - price.bounds.right) < Math.min(height(price), height(other.price))))
    .sort((a, b) => center(a.name) - center(b.name));
}

function paymentAgrees(lines: Located[], total: Located, minor: number, counted: boolean) {
  const near = lines.filter(l => center(l) > total.bounds.bottom && center(l) < center(total) + height(total) * 5)
    .sort((a, b) => center(a) - center(b));
  const marker = (pattern: RegExp) => near.filter(l => pattern.test(labelText(l))
    && Math.abs(l.bounds.left - total.bounds.left) < height(total));
  const cards = marker(/^GEG\. (?:VISA|EC-CASH)$/);
  const cash = marker(/^BAR$/);
  const change = marker(/^RUCKGELD$/);
  const value = (label: Located) => {
    const amount = rightAmount(label, near);
    if (!amount || !/^\d{1,5}[.,] ?\d{2}$/.test(amount.text)) return;
    return priceDigits(amount);
  };
  if (cards.length === 1 && !cash.length && !change.length) {
    const card = cards[0]!;
    return value(card) === minor && near.filter(l => labelText(l) === "EUR" && sameRow(l, card)).length === 1
      && near.every(l => center(l) > card.bounds.bottom || sameRow(l, card));
  }
  if (!counted || cards.length || cash.length !== 2 || change.length !== 1
    || center(cash[0]!) >= center(change[0]!) || center(change[0]!) >= center(cash[1]!)) return false;
  const given = value(cash[0]!);
  const returned = value(cash[1]!);
  return given !== undefined && returned !== undefined && given - returned === minor
    && near.filter(l => center(l) <= cash[1]!.bounds.bottom && /\d/.test(l.text)).length === 2;
}

// A fully covered EUR block with independent tender evidence is eligible
// for guarded review. Never promote a partial list or fill a missing charge.
export function taggedEuroColumn(native: NativeReceiptOcrResult) {
  const total = readAndroidReceiptTotal(native);
  if (!total || labelText(total.label) !== "SUMME" || (total.currency && total.currency !== "EUR")
    || priceDigits(total.amount) !== total.minor) return;
  const lines = native.lines.filter(located);
  if (lines.length !== native.lines.length || !lines.every(consistent)
    || lines.some(l => /[$£]|\b(?:USD|GBP|PLN|SEK|DKK|CHF|CAD|AUD)\b/i.test(l.text))) return;
  if (lines.some(l => l !== total.amount && l !== total.label && center(l) >= total.label.bounds.top
    && center(l) <= total.label.bounds.bottom && labelText(l) !== "EUR")) return;
  const above = lines.filter(l => center(l) < total.label.bounds.top && l !== total.amount);
  const headers = above.filter(l => labelText(l) === "EUR" && l.bounds.left > native.imageWidth / 2);
  if (headers.length !== 1) return;
  const header = headers[0]!;
  if (above.some(l => center(l) <= center(header) && /\d[.,] *\d{2}/.test(l.text))) return;
  const body = above.filter(l => center(l) > center(header));
  const counts = body.filter(l => /^Posten: [1-9]\d?$/i.test(l.text));
  const pairs = pairColumns(body, native.imageWidth, total.minor, "complete");
  if (pairs.length < 2 || counts.length > 1 || pairs.length * 2 + counts.length !== body.length
    || pairs.some(({ name, price }) => !taggedPrice.test(price.text) || /\b(?:refund|cash|deposit|voucher|fee|balance|savings)\b/i.test(name.text))
    || pairs.some(({ name, price }, i) => {
      if (!i) return false;
      const previous = pairs[i - 1]!;
      return center(price) - center(previous.price) < Math.min(height(price), height(previous.price)) / 2
        || center(name) - center(previous.name) < Math.min(height(name), height(previous.name)) / 2;
    })
    || pairs.reduce((sum, p) => sum + p.minor, 0) !== total.minor) return;
  const last = pairs.at(-1)!;
  if (counts.length && (Number(counts[0]!.text.split(" ")[1]) !== pairs.length
    || center(counts[0]!) <= Math.max(center(last.name), center(last.price)))) return;
  if (!paymentAgrees(lines, total.label, total.minor, counts.length === 1)) return;
  const derived = [
    ...pairs.flatMap(({ name, price }) => [name, { ...price, text: price.text.replace(/([.,]) /, "$1"), elements: [] }]),
    total.label, { ...total.amount, text: total.amount.text.replace(" ", ""), elements: [] },
  ];
  return normalizedTaggedColumn(native, derived, pairs);
}

// Preserve the original boxes and the weakest recorded confidence,
// including explicit zero. Only the derived parser text drops suffixes.
export function derivedToken(line: Located, text = line.text): Located {
  const scores = [line.confidence, ...line.elements.map(e => e.confidence)].filter(n => n !== null);
  return { ...line, text, elements: [], confidence: scores.length ? Math.min(...scores) : null };
}

export function normalizedTaggedColumn(native: NativeReceiptOcrResult, derived: Located[], pairs: Pick<GuidePair, "price">[]) {
  const { result, issues } = normalizeNativeReceiptOcr({ ...native, lines: derived });
  if (issues.length || result.observations.length !== derived.length) return;
  result.observations.at(-1)!.totalRecovery = true;
  return { result, priceColumn: Math.min(...pairs.map(p => p.price.bounds.left)) / native.imageWidth,
    reviewable: true, tiltedTotal: undefined, footerReferenceId: undefined };
}

// A printed count bounds the whole item block, not a selection of guide
// matches. Check payment and count independently before deriving any rows.
export function countedEuroColumn(native: NativeReceiptOcrResult) {
  const lines = native.lines.filter(located).sort((a, b) => center(a) - center(b));
  if (lines.length !== native.lines.length || !lines.every(consistent)
    || lines.some(l => /[$£]|\b(?:USD|GBP|PLN|SEK|DKK|CHF|CAD|AUD)\b/i.test(l.text)
      || totalLabel.test(labelText(l)) || previewLabel.test(labelText(l))
      || (frenchSummary.test(labelText(l)) && !amountDue.test(labelText(l))))) return;
  const labels = lines.filter(l => amountDue.test(labelText(l)));
  const counts = lines.filter(l => /^NOMBRE D['’]ARTICLES VENDUS\s*=\s*[1-9]\d?$/.test(labelText(l)));
  const payments = lines.filter(l => /^(?:CB EMV|CB SANS CONTACT|TRD EDENRED)$/.test(labelText(l)));
  const label = labels[0], count = counts[0], payment = payments[0];
  if (!label || !count || !payment || labels.length !== 1 || counts.length !== 1 || payments.length !== 1) return;
  const amount = rightAmount(label, lines), paid = rightAmount(payment, lines);
  if (!amount || !paid || amount === paid || label.bounds.left >= native.imageWidth / 2
    || amount.bounds.left <= native.imageWidth / 2 || paid.bounds.left <= native.imageWidth / 2
    || !/^\d{1,5}[.,]\d{2} EUR$/.test(amount.text)
    || amount.text !== paid.text || Math.abs(amount.bounds.right - paid.bounds.right) > height(amount)
    || ![label, amount, payment, paid, count].every(alignedTokens)) return;

  const start = Math.min(lines.indexOf(label), lines.indexOf(amount));
  if (lines.indexOf(count) !== start + 4
    || !lines.slice(start, start + 2).every(l => l === label || l === amount)
    || !lines.slice(start + 2, start + 4).every(l => l === payment || l === paid)
    || Math.min(payment.bounds.top, paid.bounds.top) <= Math.max(label.bounds.bottom, amount.bounds.bottom)
    || count.bounds.top <= Math.max(payment.bounds.bottom, paid.bounds.bottom)) return;

  const size = Number(count.text.split("=").at(-1));
  if (size < 3 || start < size * 2) return;
  const header = lines.slice(0, start - size * 2);
  const body = lines.slice(header.length, start);
  const first = body[0]!;
  if (header.some(l => l.bounds.bottom + height(first) > first.bounds.top
    || /€|\bEUR\b|(?:^|\s)[-+]?\d+[.,] ?\d{2}(?:\s|$)/i.test(l.text)
    || (l.bounds.left > native.imageWidth / 2 && /\d/.test(l.text))
    || /^(?:SOUS TOTAL|SUBTOTAL|REMISE|AVOIR|ESPECES|A RENDRE|CARTE|CB)\b/.test(labelText(l)))) return;

  // Only a matching eligibility summary and zero cash/change can occur
  // between the count and the VAT breakdown. Neither is another tender.
  const tail = lines.slice(start + 5);
  const vat = tail.findIndex(l => labelText(l) === "RECAPITULATIF TVA");
  const extra = vat < 0 ? tail : tail.slice(0, vat);
  if (extra.length % 2 || (vat >= 0 && tail.slice(vat).some(l =>
    /€|\b(?:EUR|ESPECES|REMISE|AVOIR|CARTE|CB|RENDU)\b|^[-−]|^\d+[.,]\d{2} [AB]$/i.test(labelText(l))))) return;
  const seen = new Set<string>();
  for (let i = 0; i < extra.length; i += 2) {
    const [left, right] = extra.slice(i, i + 2).sort((a, b) => a.bounds.left - b.bounds.left);
    if (!left || !right || !alignedTokens(left) || !alignedTokens(right) || rightAmount(left, extra) !== right) return;
    const text = labelText(left);
    if (seen.has(text) || !/^(?:TOTAL ELIGIBLE TRD|A RENDRE(?: I)?|ESPECES)$/.test(text)
      || right.text !== (text === "TOTAL ELIGIBLE TRD" ? amount.text : "0,00 EUR")) return;
    seen.add(text);
  }

  const minor = Number(amount.text.slice(0, -4).replace(/[.,]/, ""));
  const pairs = pairColumns(body, native.imageWidth, minor, "partial", euroTaggedPrice);
  if (pairs.length !== size || pairs.reduce((sum, p) => sum + p.minor, 0) !== minor
    || pairs.some(({ name, price }, i) => !alignedTokens(name) || !/^\p{L}/u.test(name.text)
      || /[-−+]\s*\d|\d\s*[x×*@]\s*\d/i.test(name.text)
      || /\b(?:CONSIGNE|RETOUR|AVOIR|FIDELITE|AVANTAGE|PROMO|FRAIS|REMISE|BON|REDUCTION|REFUND|FEE)\b/.test(labelText(name))
      || Math.abs(price.bounds.right - amount.bounds.right) > height(price)
      || Math.max(name.bounds.bottom, price.bounds.bottom) >= Math.min(label.bounds.top, amount.bounds.top)
      || (i > 0 && center(pairs[i - 1]!.price) >= center(price)))) return;
  const derived = [
    ...pairs.flatMap(({ name, price }) => [derivedToken(name), derivedToken(price, price.text.split(" ")[0]!)]),
    derivedToken(label, "SUMME"), derivedToken(amount, amount.text.slice(0, -4)),
  ];
  const column = normalizedTaggedColumn(native, derived, pairs);
  if (!column) return;
  // The derived observations begin with a product. Do not let a product
  // or an arbitrary line from the original header become the merchant.
  const storeName = header.filter(l => /^INTERMARCHE(?: |$)/.test(labelText(l))).length >= 2
    ? "Intermarché" : "Unknown store";
  return { ...column, storeName };
}
