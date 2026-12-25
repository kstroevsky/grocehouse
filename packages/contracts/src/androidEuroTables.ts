import { vatTable } from "./androidVatTables.js";
import { itemTable } from "./androidItemTables.js";
import { countedTable } from "./androidCountedTables.js";
import { alignedTokens } from "./androidKilograms.js";
import {
  alignedPrice, center, derivedToken, height, located, nonProductLabel, normalizedTaggedColumn, readAndroidPaymentEvidence, readAndroidSavings, sameRow,
} from "./androidReceiptTotal.js";
import type { NativeReceiptOcrResult } from "./receiptOcr.js";

type Token = NativeReceiptOcrResult["lines"][number];
type Line = Token & { bounds: NonNullable<Token["bounds"]> };
const byLeft = (a: Line, b: Line) => a.bounds.left - b.bounds.left;
const cents = (text: string) => Number(text.replace(/[.,]/, ""));

// Pair the entire table in print order. Require agreement with both the
// original boxes and projected baselines before consulting any totals.
function rowsOfTwo(lines: Line[], width: number, rounding?: "card" | "products") {
  if (!lines.length || lines.length % 2) return;
  const rows: { name: Line; price: Line }[] = [];
  for (let i = 0; i < lines.length; i += 2) {
    const [name, price] = lines.slice(i, i + 2).sort(byLeft);
    if (!name || !price || name.bounds.left >= width / 2 || name.bounds.right >= price.bounds.left || price.bounds.left <= width / 2
      || !sameRow(name, price) || !alignedPrice(name, price)) return;
    // ML Kit may round the vertical edge of a tilted label by one pixel.
    // Never adjust the stored box or relax checks on monetary tokens.
    const labelBox = rounding === "products" ? { ...name.bounds, top: name.bounds.top - 1, bottom: name.bounds.bottom + 1 }
      : rounding === "card" && name === lines[2] && name.text === "CARTE CREDIT"
        ? { ...name.bounds, bottom: name.bounds.bottom + 1 } : name.bounds;
    if (!alignedTokens({ ...name, bounds: labelBox }) || !alignedTokens(price)) return;
    rows.push({ name, price });
  }
  for (const { name, price } of rows) {
    const gap = Math.abs(center(name) - center(price));
    if (rows.some(other => other.name !== name && (
      alignedPrice(name, other.price) || alignedPrice(other.name, price)
      || Math.abs(center(other.name) - center(price)) <= gap
      || Math.abs(center(other.price) - center(name)) <= gap))) return;
  }
  return rows;
}

function product(line: Line) {
  const text = line.text.replace(/^(?:\+\+|#)/, "");
  return /^\p{L}/u.test(text) && !nonProductLabel({ ...line, text })
    && !/[€%*]|\d[.,]\d|\d\s*[x×@]\s*\d|\b(?:sconto|reso|deposito|vuoto|consigne|remise|avoir|frais|rabatt|pfand|discount|coupon|promo|avantage|bag)\b/i.test(text);
}

function cleanHeader(lines: Line[]) {
  return lines.every(l => !/€|\d[.,] ?\d{2}|\b(?:TOTAL|TOTALE|PAGAMENTO|RESTO|EUR|CARTE|REMISE|SCONTO)\b/i.test(l.text));
}

function italian(native: NativeReceiptOcrResult, lines: Line[]) {
  const start = lines.findIndex(l => l.text === "PREZZO IVA" || l.text === "DESCRIZIONE");
  const marker = lines.findIndex(l => l.text === "ARTICOLI");
  if (start < 0 || marker < start + 8 || !cleanHeader(lines.slice(0, start))) return;
  const count = /^\d+$/.test(lines[marker - 1]!.text) ? marker : marker + 1;
  const titles = lines.slice(start, start + 2).sort(byLeft);
  if (titles[0]!.text !== "DESCRIZIONE" || titles[1]!.text !== "PREZZO IVA"
    || !titles.every(alignedTokens) || !sameRow(titles[0]!, titles[1]!) || titles[0]!.bounds.right >= titles[1]!.bounds.left) return;
  const countRow = lines.slice(count - 1, count + 1).sort(byLeft);
  const number = countRow[1];
  if (!number || countRow[0]!.text !== "ARTICOLI" || !/^[1-9]\d?$/.test(number.text)
    || countRow[0]!.bounds.right >= number.bounds.left || !sameRow(countRow[0]!, number) || !countRow.every(alignedTokens)) return;
  const items = rowsOfTwo(lines.slice(start + 2, count - 1), native.imageWidth);
  const footer = rowsOfTwo(lines.slice(count + 1, count + 11), native.imageWidth);
  if (!items || items.length < 3 || items.length !== Number(number.text) || footer?.length !== 5) return;
  const [total, tax, card, change, paid] = footer;
  // Accept the observed M/W substitution only with independent printed
  // count, payment, amount paid, zero change and VAT checks.
  if (!total || !tax || !card || !change || !paid
    || !/^TOTALE CO[MW]PLESSIVO €$/.test(total.name.text)
    || !/^\d{1,5},\d{2}$/.test(total.price.text) || tax.name.text !== "DI CUI IVA"
    || card.name.text !== "PAGAMENTO ELETTRONICO" || card.price.text !== total.price.text
    || change.name.text !== "RESTO" || change.price.text !== "0,00"
    || paid.name.text !== "IMPORTO PAGATO" || paid.price.text !== total.price.text) return;

  const classes = new Map<string, number>();
  for (const { name, price } of items) {
    const tag = /^(\d{1,5},\d{2}) ([A-Z])$/.exec(price.text);
    if (!tag || !product(name) || !cents(tag[1]!)
      || Math.abs(price.bounds.right - total.price.bounds.right) > height(price)) return;
    const code = tag[2]!;
    classes.set(code, (classes.get(code) ?? 0) + cents(tag[1]!));
  }
  if ([...classes.values()].reduce((a, b) => a + b, 0) !== cents(total.price.text)) return;
  // VAT is a cross-check only. Never turn its digits into a product or total.
  let vat = 0;
  const rates = lines.slice(count + 11);
  if (/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2} DOC\. N [\d-]+$/.test(rates.at(-1)?.text ?? "")) rates.pop();
  for (const line of rates) {
    const rate = /^([A-Z]): IVA (\d{1,2}),00%$/.exec(line.text);
    if (!rate) return;
    const gross = classes.get(rate[1]!);
    if (!gross || !alignedTokens(line)) return;
    const percent = Number(rate[2]), divisor = 100 + percent;
    if (!percent || (gross * percent % divisor) * 2 === divisor) return;
    vat += Math.round(gross * percent / divisor);
    classes.delete(rate[1]!);
  }
  // The VAT separator can be lost. Compare the printed digits with the
  // independent class calculation without supplying any missing digit.
  if (classes.size || !/^(?:\d{1,5},\d{2}|\d{3})$/.test(tax.price.text)
    || tax.price.text.replace(",", "") !== String(vat).padStart(3, "0")) return;
  const derived = [
    ...items.flatMap(({ name, price }) => [derivedToken(name), derivedToken(price, price.text.slice(0, -2))]),
    derivedToken(total.name, "SUMME"), derivedToken(total.price),
  ];
  const column = normalizedTaggedColumn(native, derived, items);
  if (!column) return;
  const branded = lines.slice(0, start).some(l => l.text.replace(/ /g, "") === "EUROSPAR");
  return { ...column, storeName: branded ? "Eurospar" : "Unknown store" };
}

// Some labels have a second line with an unlabelled decimal multiplier.
// Use it only to verify the printed charge. It supplies no unit or quantity.
function calculatedRows(body: Line[], width: number, mixed: boolean) {
  const discount = rowsOfTwo(body.slice(-2), width)?.[0];
  if (!discount || (!mixed && !body.every(alignedTokens))) return;
  const items: { name: Line; price: Line }[] = [];
  let calculations = 0;
  for (let i = 0; i < body.length - 2;) {
    const label = body[i++]!;
    const last = label.elements.at(-1);
    const previous = items.at(-1);
    if (!label.text.startsWith("#") || label.bounds.left >= width / 2
      || (previous && (center(label) <= previous.price.bounds.bottom || center(label) <= previous.name.bounds.bottom))) return;
    if (mixed && body[i] && sameRow(label, body[i]!)) {
      const pair = rowsOfTwo([label, body[i++]!], width, "products")?.[0];
      if (!pair || pair.name !== label || center(pair.price) >= body[i]!.bounds.top
        || body.some(other => other !== label && other !== pair.price
          && (sameRow(other, pair.price) || (other.text.startsWith("#") && alignedPrice(other, pair.price))
            || (other.bounds.left > width / 2 && alignedPrice(label, other))))) return;
      items.push(pair);
      continue;
    }
    if (!alignedTokens(label)) return;
    if (last?.bounds && /^\d{1,5}[.,]\d{2}$/.test(last.text)) {
      // A joined fixed-price row needs an isolated final OCR element.
      const prev = label.elements.at(-2)?.bounds;
      if (!prev || last.bounds.left <= width / 2 || last.bounds.left - prev.right < height(label)) return;
      const name = { ...derivedToken(label, label.text.slice(0, -last.text.length - 1)),
        bounds: { ...label.bounds, right: prev.right } };
      const price = { ...derivedToken(label, last.text), bounds: last.bounds };
      const next = body[i]!;
      if (!sameRow(name, price) || !alignedPrice(name, price) || center(price) >= next.bounds.top
        || center(name) >= next.bounds.top || sameRow(next, price)) return;
      items.push({ name, price });
      continue;
    }

    const first = body[i];
    if (!first) return;
    const size = / X$/.test(first.text) ? 3 : 2;
    const cells = body.slice(i, i + size).sort(byLeft);
    i += size;
    const next = body[i];
    const price = cells.pop();
    const factor = cells[0];
    const match = /^(\d[.,]\d{2,3}) X (\d{1,5}[.,]\d{2})$/.exec(cells.map(c => c.text).join(" "));
    if (!next || !price || !factor || !match || !alignedTokens(price) || !cells.every(alignedTokens) || i > body.length - 2
      || !/^\d{1,5}[.,]\d{2}$/.test(price.text) || price.bounds.left <= width / 2
      || factor.bounds.left <= label.bounds.left || label.bounds.right >= price.bounds.left
      || center(factor) - center(label) > 1.75 * height(label)
      || cells.some((cell, j) => cell.bounds.right >= (cells[j + 1] ?? price).bounds.left
        || !sameRow(cell, price) || !alignedPrice(cell, price))
      || [...cells, price].some(c => center(c) <= label.bounds.bottom || center(c) >= next.bounds.top
        || sameRow(label, c) || sameRow(next, c))) return;
    const scale = 10 ** (match[1]!.length - 2);
    if (Math.abs(cents(match[1]!) * cents(match[2]!) - scale * cents(price.text)) >= scale / 2) return;
    // Keep the entire two-line source region and its weakest confidence.
    const name = derivedToken({ ...label, elements: [label, ...cells].flatMap(c => c.elements) });
    for (const cell of cells) {
      if (cell.confidence !== null) name.confidence = Math.min(name.confidence ?? 1, cell.confidence);
    }
    name.bounds = { ...label.bounds, right: Math.max(label.bounds.right, cells.at(-1)!.bounds.right),
      bottom: Math.max(...cells.map(c => c.bounds.bottom)) };
    items.push({ name, price });
    calculations++;
  }
  if (!calculations || items.length < 2) return;
  return [...items, discount];
}

// A loyalty reduction is one negative basket row. Never allocate it to
// either of two identical items, or infer its amount from the percentage.
function french(native: NativeReceiptOcrResult, lines: Line[], version: number) {
  const title = lines.findIndex(l => /^D[EÉ]SIGNATION$/i.test(l.text));
  const calculated = version >= 19 && lines.some(l => /^\d[.,]\d{2,3} X(?: |$)/.test(l.text));
  const start = calculated && lines[title - 1]?.text === "MONTANT €" ? title - 1 : title;
  const marker = lines.findIndex(l => l.text === "TOTAL");
  const reversed = calculated && marker > 0 && sameRow(lines[marker - 1]!, lines[marker]!);
  const end = reversed ? marker - 1 : marker;
  if (start < 0 || end < start + (calculated ? 8 : 9) || !cleanHeader(lines.slice(0, start))) return;
  const titles = lines.slice(start, start + 2).sort(byLeft);
  const payment = calculated && version >= 20 ? readAndroidPaymentEvidence(native) : undefined;
  const mixed = !!payment && payment[0]?.name === lines[marker];
  const [left, right] = titles;
  if (!left || !right || right.text !== "MONTANT €" || left.bounds.right >= right.bounds.left
    || (!sameRow(left, right) && !(mixed && left.bounds.bottom > right.bounds.top && right.bounds.bottom > left.bounds.top
      && center(right) < lines[start + 2]!.bounds.top))
    || !titles.every(alignedTokens) || !/^Vendeur \d+ \p{L}+$/iu.test(lines[start + 2]!.text)) return;
  const body = lines.slice(start + 3, end);
  const note = version >= 16 ? body.find(l => /^\(Prix Promot ?ion\)$/i.test(l.text)) : undefined;
  if (calculated && note && !mixed) return;
  const items = calculated ? calculatedRows(body.filter(l => l !== note), native.imageWidth, mixed)
    : rowsOfTwo(body.filter(l => l !== note), native.imageWidth);
  const footer = rowsOfTwo(lines.slice(end, end + 4), native.imageWidth, note ? "card" : undefined);
  if (!items || !footer || footer.length !== 2) return;
  const total = footer[0]!, card = footer[1]!;
  if (mixed && (payment[0]!.price !== total.price || payment[1]?.name !== card.name || payment[1].price !== card.price)) return;
  if (total.name.text !== "TOTAL" || card.name.text !== "CARTE CREDIT"
    || !/^\d{1,5}[.,]\d{2}$/.test(total.price.text) || total.price.text !== card.price.text) return;
  if (items.some(({ price }) => Math.abs(price.bounds.right - total.price.bounds.right) > height(price))) return;
  const discount = items.at(-1)!;
  const rate = /^AVANTAGE PRIX D['’] ?AMI ([1-9]\d?)%$/.exec(discount.name.text);
  if (!rate || !/^-\d{1,5}[.,]\d{2}$/.test(discount.price.text)) return;
  // A marked product and its unpriced note must agree. Keep the product
  // charge in the basket but exclude it from the loyalty percentage base.
  const marked = items.filter(({ name }) => /^#\*{1,2}\p{L}/u.test(name.text));
  if (marked.length !== (note ? 1 : 0)) return;
  const promo = marked[0];
  if (note && promo) {
    const next = items[items.indexOf(promo) + 1];
    if (!next || !alignedTokens(note) || note.bounds.right >= native.imageWidth / 2
      || Math.abs(note.bounds.left - promo.name.bounds.left) > height(note)
      || center(note) <= Math.max(promo.name.bounds.bottom, promo.price.bounds.bottom)
      || center(note) >= Math.min(next.name.bounds.top, next.price.bounds.top)
      || center(note) - center(promo.name) > 2 * height(note)) return;
  }
  let gross = 0, eligibleGross = 0;
  for (const item of items.slice(0, -1)) {
    const { name, price } = item;
    const label = item === promo ? derivedToken(name, name.text.replace(/^#\*{1,2}/, "#")) : name;
    // A leading zero can occur in an OCR label. Validate the remainder
    // against payment and tax terms, keeping the original text for review.
    const check = calculated ? derivedToken(label, label.text.replace(/^#0(?=[A-Z])/, "#")) : label;
    if (!label.text.startsWith("#") || !product(check) || !/^\d{1,5}[.,]\d{2}$/.test(price.text)
      || !cents(price.text)) return;
    gross += cents(price.text);
    if (item !== promo) eligibleGross += cents(price.text);
  }
  const saving = -cents(discount.price.text), due = cents(total.price.text);
  if (saving <= 0 || due <= 0 || gross - saving !== due
    || Math.abs(eligibleGross * Number(rate[1]) - saving * 100) >= 50
    || (promo && Math.abs(gross * Number(rate[1]) - saving * 100) <= 50)) return;

  const tail = lines.slice(end + 4);
  const eligibilityText = tail[0]?.text ?? "";
  const eligible = /^\(Payable en titre restaurant (\d+[.,]\d{2})\)$/i.exec(
    note ? eligibilityText.replace("Payab le", "Payable") : eligibilityText);
  if (eligible) {
    if (!alignedTokens(tail[0]!) || cents(eligible[1]!) !== due) return;
    tail.shift();
  }
  const [vat, net, tax] = tail.slice(0, 3).sort(byLeft);
  const summaryCells = tail.slice(3, 5).sort(byLeft);
  const [caption, repeated] = summaryCells;
  // A tilted tax table may straddle the row boundary by a pixel. Both
  // rows must share a displacement, with two distinct, non-overlapping tax boxes.
  const projected = calculated && vat && net && tax && caption && repeated
    && caption.bounds.right < repeated.bounds.left && summaryCells.every(alignedTokens)
    && tax.bounds.bottom < repeated.bounds.top && vat.bounds.bottom < caption.bounds.top
    && sameRow(net, tax) && alignedPrice(vat, tax) && Math.abs(center(caption) - center(repeated) - (center(vat) - center(tax))) < height(tax) / 8
    && Math.abs(repeated.bounds.right - tax.bounds.right) < height(tax) / 2
    && ([[vat, tax], [caption, repeated]] as const).every(([a, b]) =>
      Math.abs(center(a) - center(b)) <= Math.min(height(a), height(b)) * 0.65 + 1);
  const summary = projected ? { name: caption, price: repeated } : rowsOfTwo(summaryCells, native.imageWidth)?.[0];
  const percent = vat && /^TVA \d+ (\d{1,2}[.,]\d{2})%[A-Z]?$/i.exec(vat.text);
  if (!vat || !net || !tax || !percent || !cents(percent[1]!) || vat.bounds.right >= net.bounds.left || net.bounds.right >= tax.bounds.left
    || !sameRow(vat, net) || (!projected && !sameRow(vat, tax)) || ![vat, net, tax].every(alignedTokens)
    || ![net, tax].every(l => /^\d{1,5}[.,]\d{2}$/.test(l.text))
    || cents(net.text) + cents(tax.text) !== due || summary?.name.text.toUpperCase() !== "TOTAL TVA"
    || Math.abs(cents(net.text) * cents(percent[1]!) - cents(tax.text) * 10000) >= 5000
    || tax.text !== summary.price.text || tail.slice(5).some(l =>
      !(mixed && /^Ticket :\d+\.\d+ Le \d{2}\/\d{2}\/\d{4} \d{2}h\d{2} [a-z0-9]+$/i.test(l.text))
      && !((note || calculated) && /^Ticket:\d+\.\d+ Le \d{2}\/\d{2}\/\d{4} \d{2}h\d{2} B[a-z0-9]+$/i.test(l.text))
      && !/^Ticket:\d+\. ?\d+ Le \d{2}\/\d{2}\/\d{4} \d{2}h\d{2} B\d+$/.test(l.text)
      && /€|\d[.,] ?\d{2}|\b(?:TOTAL|CARTE|TVA|EUR|REMISE|AVOIR)\b/i.test(l.text))) return;

  const derived = [
    ...items.flatMap(({ name, price }) => [derivedToken(name), derivedToken(price)]),
    derivedToken(total.name, "SUMME"), derivedToken(total.price),
  ];
  const column = normalizedTaggedColumn(native, derived, items);
  if (!column) return;
  column.result.observations[2 * (items.length - 1)]!.basketDiscount = true;
  const branded = lines.slice(0, start).some(l => /^BIO C BON\b/i.test(l.text));
  return { ...column, storeName: branded ? "Bio C' Bon" : "Unknown store" };
}

// The gross, savings, amount due and debit payment must be distinct rows.
// Keep the signed savings summary once, never the repeated breakdown.
function multibuy(native: NativeReceiptOcrResult, lines: Line[]) {
  const savings = readAndroidSavings(native);
  if (savings?.kind !== "basket" || lines[0]?.text !== "TESCO") return;
  const { gross, paid } = savings;
  const reduction = savings.reductions[0]!;
  const end = Math.min(lines.indexOf(gross.name), lines.indexOf(gross.price));
  const firstPrice = lines.findIndex(l => /^EUR/.test(l.text));
  if (firstPrice < 1 || firstPrice >= end) return;
  const start = sameRow(lines[firstPrice - 1]!, lines[firstPrice]!) ? firstPrice - 1 : firstPrice;
  if (!start || !cleanHeader(lines.slice(0, start))
    || lines.slice(0, start).some(l => /\d/.test(l.text) || l.bounds.left > native.imageWidth / 2)) return;
  const rows = rowsOfTwo(lines.slice(start, end), native.imageWidth, "products");
  if (!rows || rows.length < 3 || !rows.some(r => /^EUR[1-9]/.test(r.price.text))
    || !/^EUR\d{1,5}\.\d{2}$/.test(gross.price.text)) return;
  const items: { name: Line; price: Line }[] = [];
  let sum = 0;
  for (const [index, { name, price }] of rows.entries()) {
    if (!product(name) || Math.abs(price.bounds.right - gross.price.bounds.right) > height(price)) return;
    const match = /^EUR(\d{1,5}|O)\. ?(\d{2})$/.exec(price.text);
    if (!match) return;
    // The zero in EUR0.xx can look like O. Require another independent
    // occurrence of the same label and digits. Never fill a residual.
    const uncertain = match[1] === "O";
    if (uncertain && ![rows[index - 1], rows[index + 1]].some(other => other?.name.text === name.text
      && other.price.text.replace(" ", "") === price.text.replace(" ", ""))) return;
    const text = (uncertain ? "0" : match[1]) + "." + match[2];
    if (!cents(text)) return;
    sum += cents(text);
    const charge = derivedToken(price, text);
    if (uncertain) charge.confidence = 0;
    items.push({ name, price: charge });
  }
  if (sum !== gross.minor || !alignedTokens(gross.price) || !alignedTokens(gross.name)
    || !alignedPrice(gross.name, gross.price)
    || !lines.slice(end, end + 2).every(l => l === gross.name || l === gross.price)
    || lines[end + 2]?.text !== "MULTIBUY SAVINGS" || !alignedTokens(lines[end + 2]!)) return;
  const footer = rowsOfTwo(lines.slice(end + 3, end + 11), native.imageWidth);
  if (footer?.length !== 4 || footer[0]!.price !== reduction.price
    || !/^CC [\p{L} ]+$/u.test(footer[1]!.name.text) || footer[1]!.price.text !== reduction.price.text
    || !rows.some(r => r.name.text.toUpperCase() === footer[1]!.name.text.slice(3).toUpperCase())
    || footer[2]!.price !== paid.price || footer[3]!.name.text.toUpperCase() !== "DEBIT MASTERCARD"
    || footer[3]!.price.text !== paid.price.text) return;

  const tail = lines.slice(end + 11);
  if (tail.filter(l => l.text === "CHANGE DUE").length !== 1
    || tail.filter(l => l.text === "Qualifying Spend").length !== 1) return;
  if (tail.some(l => /^(?:CASH|REFUND|TOTAL|CARD|DEBIT|PAYMENT|BALANCE|DISCOUNT|VOUCHER)\b/i.test(l.text))) return;
  const amounts = tail.filter(l => /€|EUR|\d[.,] ?\d{2}/i.test(l.text));
  const [change, spend] = amounts;
  if (amounts.length !== 2 || !change || !spend || !/^EUR[0O]\.00$/.test(change.text)
    || spend.text !== paid.price.text || !amounts.every(alignedTokens)
    || !tail.some(l => l.text === "CHANGE DUE" && l.bounds.right < change.bounds.left && sameRow(l, change))
    || !tail.some(l => l.text === "Qualifying Spend" && l.bounds.right < spend.bounds.left && sameRow(l, spend))) return;
  const derived = [
    ...items.flatMap(({ name, price }) => [derivedToken(name), price]),
    derivedToken(reduction.name), derivedToken(reduction.price),
    derivedToken(paid.name, "SUMME"), derivedToken(paid.price),
  ];
  const column = normalizedTaggedColumn(native, derived, [...items, reduction]);
  if (!column) return;
  column.result.observations[2 * items.length]!.basketDiscount = true;
  return { ...column, storeName: "Tesco" };
}

export function internationalEuroColumn(native: NativeReceiptOcrResult, layout: "italian" | "french" | "dutch" | "departments" | "units" | "taxCode" | "multibuy" | "vatCodes" | "vatBalance", version: number) {
  const lines = native.lines.filter(located).sort((a, b) => center(a) - center(b) || byLeft(a, b));
  if (lines.length !== native.lines.length || lines.some(l => /[$£]|\b(?:USD|CHF|GBP|PLN|SEK|DKK|CAD|AUD)\b/i.test(l.text)
    || l.elements.map(e => e.text).join(" ") !== l.text)) return;
  if (layout === "vatCodes" || layout === "vatBalance") return vatTable(native, lines, layout);
  if (layout === "multibuy") return multibuy(native, lines);
  if (layout === "units" || layout === "taxCode") return itemTable(native, lines, layout);
  if (layout === "dutch" || layout === "departments") return countedTable(native, lines, layout);
  return layout === "italian" ? italian(native, lines) : french(native, lines, version);
}
