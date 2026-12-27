import { alignedTokens } from "./androidKilograms.js";
import {
  alignedPrice, center, derivedToken, height, nonProductLabel, normalizedTaggedColumn, sameRow,
} from "./androidReceiptTotal.js";
import type { NativeReceiptOcrResult } from "./receiptOcr.js";

type Token = NativeReceiptOcrResult["lines"][number];
type Line = Token & { bounds: NonNullable<Token["bounds"]> };
type Item = { name: Line; price: Line; units?: { count: number; unitMinor: number } };
const byLeft = (a: Line, b: Line) => a.bounds.left - b.bounds.left;
const cents = (text: string) => Number(text.replace(/[.,]/, ""));
const money = /^\d{1,5}[.,]\d{2}$/;

function row(cells: Line[]) {
  return cells.every((cell, i) => sameRow(cells[0]!, cell)
    && (!i || cells[i - 1]!.bounds.right < cell.bounds.left));
}

function product(name: Line) {
  return !nonProductLabel(name) && /\p{L}{2}/u.test(name.text)
    && !/[€%]|\d[.,]\d|\b(?:consigne|remise|avoir|frais|rabatt|pfand|discount|coupon|promo|avantage|bag|EUR|articles?)\b/i.test(name.text);
}

// Quantities are separate printed cells. Neither the tax tag nor a package
// size in the description can supply a count.
function unitRows(lines: Line[], width: number) {
  const start = lines.findIndex(l => l.text === "Article");
  const end = lines.findIndex(l => /^Nombre de lignes: [1-9]\d?$/.test(l.text));
  if (start < 0 || end < start + 11 || !outsideTable(lines.slice(0, start))) return;
  const titles = lines.slice(start, start + 3).sort(byLeft);
  if (!row(titles) || !titles.every(alignedTokens) || titles[1]?.text !== "P.U.EUR Qté" || titles[2]?.text !== "EUR") return;
  const count = Number(lines[end]!.text.split(":")[1]);
  if (end - start - 3 !== count * 4 || !alignedTokens(lines[end]!)) return;
  const items: Item[] = [];
  const controls: Line[] = [];
  let sum = 0;
  for (let i = start + 3; i < end; i += 4) {
    const cells = lines.slice(i, i + 4).sort(byLeft);
    const [name, unit, quantity, price] = cells;
    if (!name || !unit || !quantity || !price || !row(cells) || !cells.every(alignedTokens)
      || !product(name) || !/^\p{L}/u.test(name.text) || /\d\s*[x×*@]\s*\d/i.test(name.text) || !money.test(unit.text)
      || !/^[1-9]\d?$/.test(quantity.text) || !/^\d{1,5},\d{2} A T$/.test(price.text)
      || unit.bounds.left < titles[1]!.bounds.left || quantity.bounds.right > titles[1]!.bounds.right
      || price.bounds.left <= width / 2 || !cells.slice(1).every(l => alignedPrice(name, l))) return;
    const units = { count: Number(quantity.text), unitMinor: cents(unit.text) };
    const paid = price.text.split(" ")[0]!;
    if (!units.unitMinor || units.count * units.unitMinor !== cents(paid)) return;
    sum += cents(paid);
    controls.push(unit, quantity);
    const scores = cells.map(l => derivedToken(l).confidence).filter(c => c !== null);
    items.push({ name, price: { ...derivedToken(price, paid), confidence: scores.length ? Math.min(...scores) : null }, units });
  }
  if (controls.some(l => items.filter(({ name }) => alignedPrice(name, l)).length !== 1)) return;
  const tail = lines.slice(end + 1);
  // The eligibility amount is a summary, never a second payment.
  const [total, amount, net, eligible, eligibleAmount, card, paid, heading, beforeTax, rate, taxes, base] = tail;
  if (!total || !amount || !net || !eligible || !eligibleAmount || !card || !paid || !heading || !beforeTax || !rate || !taxes || !base
    || ![total, eligible, card, heading, beforeTax].every(alignedTokens)
    || !/^[AÀ] payer$/.test(total.text) || !money.test(amount.text) || cents(amount.text) !== sum
    || !row([total, amount]) || !alignedPrice(total, amount)
    || eligible.text !== "Total éligible TR (T):" || !row([eligible, eligibleAmount])
    || card.text !== "Carte" || !row([card, paid]) || ![amount, eligibleAmount, paid].every(l =>
      l.text === amount.text && l.bounds.left > width / 2 && alignedTokens(l))) return;
  const tax = /^(\d+,\d{2}) (\d+,\d{2})$/.exec(taxes.text);
  if (heading.text !== "TVA Taux MONT.TTC MONT.TVA" || beforeTax.text !== "TOTAL HT"
    || !row([heading, beforeTax]) || rate.text !== "A 5,5%" || !row([rate, taxes, base])
    || !tax || !money.test(base.text) || net.text !== base.text + " HT" || tax[1] !== amount.text
    || ![net, rate, taxes, base].every(alignedTokens)
    || cents(base.text) + cents(tax[2]!) !== sum || Math.abs(cents(base.text) * 55 - cents(tax[2]!) * 1000) >= 500) return;
  if (!outsideTable(tail.slice(12))) return;
  const branded = tail.slice(12).some(l => /\blidl\.fr\b/i.test(l.text));
  return { items, total, amount, storeName: branded ? "Lidl" : "Unknown store" };
}

// The leading digit identifies the VAT class. It is not a piece count.
// Require the same code on every product and in the single-rate tax table.
function taxCodeRows(lines: Line[], width: number) {
  const start = lines.findIndex(l => /^T[VU]A DESCRIPTIO[NM]$/.test(l.text));
  const end = lines.findIndex(l => /^[1-9]\d? ARTICLE \(S\)$/.test(l.text));
  if (start < 0 || end < start + 8 || !outsideTable(lines.slice(0, start))) return;
  const titles = lines.slice(start, start + 2);
  if (!row(titles) || !titles.every(alignedTokens) || !/^QTE X P\.U\.L? MONTANT TTC$/.test(titles[1]!.text)) return;
  const [count, total, amount] = lines.slice(end, end + 3).sort(byLeft);
  const [paidBy, paid] = lines.slice(end + 3, end + 5).sort(byLeft);
  if (!count || !total || !amount || !paidBy || !paid || count !== lines[end]
    || total.text !== "TOTAL A PAYER" || paidBy.text !== "TITRES RESTAURANT EUR"
    || !row([count, total, amount]) || !row([paidBy, paid]) || !alignedPrice(total, amount)
    || !alignedPrice(paidBy, paid) || ![count, total, amount, paidBy, paid].every(alignedTokens)
    || !/^\d{1,5}[.,]\d{2}€$/.test(amount.text) || paid.text !== amount.text) return;
  const due = cents(amount.text.slice(0, -1));
  const tail = lines.slice(end + 5);
  const [rateHeader, taxHeader, netHeader] = tail.slice(0, 3).sort(byLeft);
  const [rate, tax, net] = tail.slice(3, 6).sort(byLeft);
  const [summary, totalTax, totalNet] = tail.slice(6, 9).sort(byLeft);
  const [eligible, eligibleAmount] = tail.slice(9, 11).sort(byLeft);
  if (!rateHeader || !taxHeader || !netHeader || !rate || !tax || !net || !summary || !totalTax || !totalNet
    || !eligible || !eligibleAmount || !tail.slice(0, 11).every(alignedTokens)
    || !row([rateHeader, taxHeader, netHeader]) || rateHeader.text !== "Taux" || !/^T[VU]A\.$/.test(taxHeader.text)
    || netHeader.text !== "Hors Taxe" || !row([rate, tax, net]) || !row([summary, totalTax, totalNet])
    || summary.text !== "Totaux:" || !money.test(totalTax.text) || !money.test(totalNet.text)
    || tax.text.replace(/\)$/, "") !== totalTax.text || net.text !== totalNet.text
    || cents(net.text) + cents(totalTax.text) !== due || !row([eligible, eligibleAmount])
    || eligible.text !== "(" + count.text.split(" ")[0] + ") Articles Eligibles aux TR"
    || [amount, paid, eligibleAmount].some(l => l.bounds.left <= width / 2)
    || eligibleAmount.text !== amount.text || !outsideTable(tail.slice(11))) return;
  const code = /^(\d)> (\d{1,2}[.,]\d{2})$/.exec(rate.text);
  if (!code || !cents(totalTax.text) || Math.abs(cents(net.text) * cents(code[2]!) - cents(totalTax.text) * 10000) >= 5000) return;

  const items: Item[] = [];
  let sum = 0;
  const body = lines.slice(start + 2, end);
  for (let i = 0; i < body.length;) {
    const first = body[i++]!;
    const separate = first.text === code[1];
    const label = separate ? body[i++] : first;
    const price = body[i++];
    if (!label || !price || !row(separate ? [first, label, price] : [label, price])
      || (separate && !alignedTokens(first)) || (!separate && !label.text.startsWith(code[1] + " "))
      || label.bounds.left >= width / 2 || !alignedTokens(price) || !/^\d{1,5}[.,]\d{2}€$/.test(price.text)) return;
    const text = separate ? label.text : label.text.slice(2);
    // Keep uncertain package markings as printed. Never interpret them as a multiplier.
    if (!product({ ...label, text: text.replace(/^(?:\*|x\d{3,4} )/i, "") })
      || /\d\s*[x×*@]\s*\d/i.test(text) || !label.elements.length
      || label.elements.some(e => !e.bounds || e.bounds.left < label.bounds.left || e.bounds.right > label.bounds.right
        || e.bounds.top > center(label) || e.bounds.bottom < center(label))) return;
    const value = price.text.slice(0, -1);
    if (!cents(value)) return;
    sum += cents(value);
    items.push({ name: derivedToken(label, text), price: derivedToken(price, value) });
  }
  if (items.length !== Number(count.text.split(" ")[0]) || sum !== due) return;
  const branded = lines.slice(0, start).some(l => /^CITY\b/.test(l.text))
    && tail.some(l => /\bcarrefour\.fr\b|\bcarrefour\.com\b/i.test(l.text));
  return { items, total, amount: derivedToken(amount, amount.text.slice(0, -1)), storeName: branded ? "Carrefour City" : "Unknown store" };
}

function outsideTable(lines: Line[]) {
  return lines.every(l => !/€|^CARTE\b|\b(?:EUR|TOTAL|REMISE|AVOIR|ESPECES|RENDU)\b|(?:^|\s)[+−-]?\d+[.,] ?\d{2}(?:\s|$)/i.test(l.text));
}

export function itemTable(native: NativeReceiptOcrResult, lines: Line[], layout: "units" | "taxCode") {
  const table = layout === "units" ? unitRows(lines, native.imageWidth) : taxCodeRows(lines, native.imageWidth);
  if (!table) return;
  const { items, total, amount, storeName } = table;
  for (const { name, price } of items) {
    if (name.bounds.left >= native.imageWidth / 2 || price.bounds.left <= native.imageWidth / 2
      || Math.abs(price.bounds.right - amount.bounds.right) > 2 * height(price)
      || !sameRow(name, price) || !alignedPrice(name, price)
      || items.some(other => other.name !== name && (alignedPrice(name, other.price) || alignedPrice(other.name, price)
        || sameRow(name, other.price) || sameRow(other.name, price)))) return;
  }
  const derived = [
    ...items.flatMap(({ name, price }) => [derivedToken(name), price]),
    derivedToken(total, "SUMME"), derivedToken(amount),
  ];
  const column = normalizedTaggedColumn(native, derived, items);
  if (!column) return;
  items.forEach(({ units }, i) => {
    if (units) column.result.observations[i * 2]!.unitColumn = {
      ...units, priceY: column.result.observations[i * 2 + 1]!.y,
    };
  });
  return { ...column, storeName };
}
