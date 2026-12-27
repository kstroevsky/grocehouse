import { alignedTokens } from "./androidKilograms.js";
import {
  alignedPrice, center, height, located, nonProductLabel, priceDigits, readAndroidReceiptTotal, sameRow,
} from "./androidReceiptTotal.js";
import type { NativeReceiptOcrResult } from "./receiptOcr.js";

type RawLine = NativeReceiptOcrResult["lines"][number];
type Line = RawLine & { bounds: NonNullable<RawLine["bounds"]> };
const splitCount = /^([2-9]|[1-9]\d) Stk [xX]$/;
const byLeft = (a: Line, b: Line) => a.bounds.left - b.bounds.left;

export function hasSplitPieceCount(lines: NativeReceiptOcrResult["lines"]) {
  return lines.some(l => splitCount.test(l.text));
}

// All rows between the item list and tax table must be accounted for.
// A payment or change amount can corroborate a total but cannot supply it.
function paymentMatches(rows: Line[], total: Line, minor: number) {
  function moneyRow(label: RegExp) {
    const row = rows.splice(0, 3).sort(byLeft);
    const [name, currency, value] = row;
    if (!name || !currency || !value || !label.test(name.text) || currency.text !== "EUR"
      || name.bounds.right >= currency.bounds.left || currency.bounds.right >= value.bounds.left
      || !row.every(l => sameRow(l, name)) || !alignedTokens(value)
      || Math.abs(value.bounds.right - total.bounds.right) > height(total)
      || !/^\d{1,5}[.,] ?\d{2}$/.test(value.text)) return;
    return { name, minor: priceDigits(value) };
  }
  const due = moneyRow(/^SUMME$/i);
  if (!due || due.minor !== minor) return false;
  // A separator can be detected as a tiny nonnumeric fragment.
  const mark = rows[0];
  if (mark && /^[a-z]{1,2}$/i.test(mark.text) && height(mark) < height(total) / 5
    && mark.bounds.right - mark.bounds.left > height(mark) * 5
    && mark.bounds.top > total.bounds.bottom && mark.bounds.right < total.bounds.left
    && rows[1] && mark.bounds.bottom < rows[1].bounds.top) rows.shift();
  const paid = moneyRow(/^Geg\. (?:VISA|EC-Cash|BAR)$/i);
  if (!paid?.minor || paid.name.bounds.top <= total.bounds.bottom) return false;
  if (!/BAR$/i.test(paid.name.text)) return !rows.length && paid.minor === minor;
  const change = moneyRow(/^Rückgeld BAR$/i);
  return !rows.length && change?.minor !== undefined && !sameRow(change.name, paid.name)
    && paid.minor - change.minor === minor;
}

// Read only a complete net/tax/gross table. A/B class totals check the
// printed item charges independently of their overall sum.
function taxMatches(rows: Line[], classes: Map<string, number>, minor: number) {
  if (rows.length !== 4 * (classes.size + 2)) return false;
  const headings = rows.slice(0, 4).sort(byLeft);
  if (headings.map(l => l.text).join("|") !== "Steuer %|Netto|Steuer|Brutto"
    || !headings.every(l => sameRow(headings[0]!, l))) return false;
  const seen = new Set<string>();
  let netSum = 0, taxSum = 0;
  for (let i = 4; i < rows.length; i += 4) {
    const row = rows.slice(i, i + 4).sort(byLeft);
    const label = row[0]!;
    if (!row.every((l, j) => sameRow(l, label) && (!j || l.bounds.left > row[j - 1]!.bounds.right))
      || row.slice(1).some(l => !/^\d+[.,]\d{2}$/.test(l.text) || !alignedTokens(l))) return false;
    const [net, tax, gross] = row.slice(1).map(priceDigits);
    if (net === undefined || tax === undefined || !gross || net + tax !== gross || tax > net) return false;
    if (i === rows.length - 4) {
      return /^[BG]esa[mn]tbetrag$/i.test(label.text) && gross === minor && net === netSum && tax === taxSum;
    }
    netSum += net;
    taxSum += tax;
    const code = /^([AB])= \d{1,2}[.,]\d{1,2}%$/.exec(label.text)?.[1];
    if (!code || seen.has(code) || classes.get(code) !== gross) return false;
    seen.add(code);
  }
  return false;
}

export function prepareSplitPieces(native: NativeReceiptOcrResult) {
  const lines = native.lines.filter(located).sort((a, b) => center(a) - center(b) || byLeft(a, b));
  const tax = lines.findIndex(l => l.text === "Steuer %");
  if (tax < 0) return;
  // Gesamtbetrag can repeat the total inside the independently checked tax table.
  const total = readAndroidReceiptTotal({ ...native, lines: lines.slice(0, tax) });
  if (!total || total.currency !== "EUR" || !/^SUMME$/i.test(total.label.text)
    || lines.length !== native.lines.length || lines.some(l => /[$£]|\b(?:USD|GBP|CHF|PLN|SEK|DKK|CAD|AUD)\b/i.test(l.text)
      || l.elements.map(e => e.text).join(" ") !== l.text)) return;
  const end = total.label.bounds.top;
  const above = lines.filter(l => center(l) < end);
  const headers = above.filter(l => l.text === "EUR" && l.bounds.left > native.imageWidth / 2);
  const header = headers[0];
  if (headers.length !== 1 || !header) return;
  const prefix = above.slice(0, above.indexOf(header));
  if (prefix.some(l => /\d[.,] ?\d{2}|\bStk\b|\bEUR\b/i.test(l.text))) return;
  const body = above.slice(prefix.length + 1);
  const derived: Line[] = [header];
  const classes = new Map<string, number>();
  let sum = 0, products = 0, splits = 0;
  for (let i = 0; i < body.length;) {
    const [name, price] = body.slice(i, i + 2).sort(byLeft);
    if (!name || !price || !/^\p{L}/u.test(name.text) || nonProductLabel(name)
      || /^(?:Geg\.|Summe|Betrag|Steuer|Bar\b|Gebühr|Zahlung)/i.test(name.text)
      || /[€*]|\d+\s*[x×]\s*\d|\d[.,]\d|\b(?:pfand|rabatt|storno|gutschein|leergut|preisvorteil|deposit|discount|coupon)\b/i.test(name.text)
      || !/^\d{1,5}[.,] ?\d{2} [AB]$/.test(price.text) || !alignedTokens(price)
      || name.bounds.right >= price.bounds.left || price.bounds.left <= native.imageWidth / 2
      || Math.abs(price.bounds.right - header.bounds.right) > 2 * height(price)
      || !sameRow(name, price) || !alignedPrice(name, price)
      || body.some(l => l !== name && l !== price && (sameRow(l, name) || sameRow(l, price)))) return;
    const charge = priceDigits(price);
    if (!charge) return;
    const code = price.text.slice(-1);
    classes.set(code, (classes.get(code) ?? 0) + charge);
    sum += charge;
    products++;
    derived.push(name, price);
    i += 2;
    // ML Kit may return the right fragment first, even on a level row.
    const next = body[i], following = body[i + 1];
    if (next && following && splitCount.test(following.text) && sameRow(next, following)) {
      body[i] = following;
      body[i + 1] = next;
    }
    const count = body[i];
    if (!count || !/^\d+ Stk [xX]/.test(count.text)) continue;
    if (!alignedTokens(count) || count.bounds.left < name.bounds.left) return;
    i++;
    const split = splitCount.exec(count.text);
    if (!split) {
      derived.push(count);
      continue;
    }
    const unit = body[i];
    if (!unit || !/^\d{1,5}[.,] ?\d{2}$/.test(unit.text) || !alignedTokens(unit)
      || unit.bounds.left <= count.bounds.right || unit.bounds.right >= native.imageWidth / 2
      || !sameRow(count, unit) || unit.bounds.left - count.bounds.right > 3 * height(count)) return;
    const unitMinor = priceDigits(unit);
    if (!unitMinor || Number(split[1]) * unitMinor !== charge) return;
    // Keep both token groups for the existing geometry and domain checks.
    const elements = [...count.elements, ...unit.elements];
    const scores = [count, unit, ...elements].map(e => e.confidence).filter(c => c !== null);
    derived.push({ ...count, text: count.text + " " + unit.text, elements,
      confidence: scores.length ? Math.min(...scores) : null,
      bounds: { left: count.bounds.left, right: unit.bounds.right, top: Math.min(count.bounds.top, unit.bounds.top),
        bottom: Math.max(count.bounds.bottom, unit.bounds.bottom) } });
    splits++;
    i++;
  }
  if (!splits || products < 3 || sum !== total.minor || tax <= above.length
    || !paymentMatches(lines.slice(above.length, tax), total.amount, sum)
    || !taxMatches(lines.slice(tax), classes, sum)) return;
  return { lines: [...derived, total.label, total.amount],
    storeName: prefix.some(l => /^REWE$/i.test(l.text)) ? "REWE" : "Unknown store" };
}
