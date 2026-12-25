import { alignedTokens } from "./androidKilograms.js";
import {
  center, derivedToken, height, nonProductLabel, normalizedTaggedColumn, sameRow,
} from "./androidReceiptTotal.js";
import type { NativeReceiptOcrResult } from "./receiptOcr.js";

type Token = NativeReceiptOcrResult["lines"][number];
type Line = Token & { bounds: NonNullable<Token["bounds"]> };
const leftFirst = (a: Line, b: Line) => a.bounds.left - b.bounds.left;
const digits = (text: string) => Number(text.replace(/[.,]/, ""));

// Measure the vertical displacement at the heading and total independently.
// Both must give each price the same unique owner in the printed order.
export function matchItems(body: Line[], width: number, shifts: number[]) {
  const names = body.filter(l => l.bounds.left < width / 2);
  const prices = body.filter(l => l.bounds.left > width / 2);
  if (names.length < 3 || names.length !== prices.length || body.length !== names.length * 2) return;
  const edge = Math.min(...prices.map(l => l.bounds.left));
  const rows: { name: Line; price: Line }[] = [];
  for (const [i, name] of names.entries()) {
    const price = prices[i]!;
    if (name.bounds.right >= edge || !alignedTokens(price) || !name.elements.length
      || price.bounds.left - edge > height(price)
      || name.elements.some(e => !e.bounds || e.bounds.left < name.bounds.left || e.bounds.right > name.bounds.right
        || e.bounds.top < name.bounds.top - 1 || e.bounds.bottom > name.bounds.bottom + 1
        || e.bounds.top > center(name) || e.bounds.bottom < center(name))) return;
    for (const shift of shifts) {
      const expected = center(name) + shift;
      const gap = Math.abs(expected - center(price));
      if (gap >= height(price) / 2 || Math.abs(shift) > height(name)
        || names.some(other => other !== name && Math.abs(center(other) + shift - center(price)) <= gap)
        || prices.some(other => other !== price && Math.abs(center(other) - expected) <= gap)) return;
    }
    rows.push({ name, price });
  }
  return rows;
}

export function product(line: Line) {
  const text = line.text.replace(/^[A-Z] /, "");
  return !nonProductLabel({ ...line, text }) && /\p{L}{2}/u.test(text)
    && !/[€%*]|\d[.,]\d|\d\s*[x×@]\s*\d|\b(?:korting|statiegeld|retour|remise|avoir|frais|rabatt|pfand|discount|coupon|promo|avantage|bag|EUR|artikel|artikelen|articles)\b/i.test(line.text);
}

function dutch(lines: Line[], width: number) {
  const start = lines.findIndex(l => l.text === "OMSCHRIJVING");
  const count = lines.findIndex(l => l.text === "Aantal");
  if (start < 0 || count < start + 8 || lines[start + 1]?.text !== "EUR"
    || !cleanPrefix(lines.slice(0, start))) return;
  const head = lines[start]!, currency = lines[start + 1]!;
  const [label, number, total, amount, card, paid, copy] = lines.slice(count);
  if (!label || !number || !total || !amount || !card || !paid || copy?.text !== "Kopie Kaarthouder"
    || !/^\d{1,2} art\.$/.test(number.text) || !sameRow(label, number)
    || total.text !== "Totaal" || card.text !== "Bankpas" || !/^\d{1,5},\d{2}$/.test(amount.text)
    || amount.text !== paid.text || !sameRow(total, amount) || !sameRow(card, paid)
    || label.bounds.right >= number.bounds.left || ![currency, number, amount, paid].every(alignedTokens)
    || [currency, amount, paid].some(l => l.bounds.left <= width / 2)
    || [head, label, total, card].some(l => l.bounds.right >= width / 2)) return;
  const rows = matchItems(lines.slice(start + 2, count), width,
    [center(currency) - center(head), center(amount) - center(total)]);
  if (!rows || rows.length < 4) return;
  const classes = new Map<string, number>();
  let discount = -1, sum = 0, lastClass = "";
  for (const [i, { name, price }] of rows.entries()) {
    if (name.text === "Lidl Plus korting") {
      if (!lastClass || discount >= 0 || !/^-\d{1,5},\d{2}$/.test(price.text)) return;
      discount = i;
      const saving = -digits(price.text);
      if (!saving || saving >= digits(rows[i - 1]!.price.text.split(" ")[0]!)) return;
      classes.set(lastClass, classes.get(lastClass)! - saving);
      sum -= saving;
    } else {
      const tag = /^(\d{1,5},\d{2}) ([A-Z])$/.exec(price.text);
      if (!product(name) || !tag || !digits(tag[1]!)) return;
      lastClass = tag[2]!;
      classes.set(lastClass, (classes.get(lastClass) ?? 0) + digits(tag[1]!));
      sum += digits(tag[1]!);
    }
  }
  if (discount < 0 || rows.length - 1 !== Number(number.text.split(" ")[0]) || sum !== digits(amount.text)) return;

  const vat = lines.findIndex(l => l.text === "Bedr.Excl");
  const terminal = lines.slice(count + 7, vat);
  const totals = terminal.filter(l => /€|\b(?:EUR|TOTAAL|KORTING|WISSELGELD|CONTANT)\b|\d[.,] ?\d{2}/i.test(l.text));
  if (vat <= count || totals.length !== 1 || totals[0]!.text !== "Totaal EUR " + amount.text
    || !alignedTokens(totals[0]!) || terminal.filter(l => l.text === "Kaartbetaling").length !== 1
    || !terminal.some(l => l.text === "Kaartbetaling" && l.bounds.right < totals[0]!.bounds.left && sameRow(l, totals[0]!))
    || terminal.at(-1)?.text !== "Betaling gelukt" || lines[vat + 1]?.text !== "BTW"
    || lines[vat + 2]?.text !== "Bedr.Incl") return;
  const taxRows = lines.slice(vat + 3, -2);
  if (taxRows.length !== classes.size * 4 || lines.at(-2)?.text !== "Jouw totale besparing is"
    || !alignedTokens(lines.at(-1)!) || lines.at(-1)?.text !== rows[discount]!.price.text.slice(1) + " EUR") return;
  for (let i = 0; i < taxRows.length; i += 4) {
    const row = taxRows.slice(i, i + 4).sort(leftFirst);
    const code = /^([A-Z]) ?(\d{1,2})$/.exec(row[0]!.text);
    if (!code || !row.every((l, j) => sameRow(row[0]!, l) && alignedTokens(l) && (!j || l.bounds.left > row[j - 1]!.bounds.right))
      || row.slice(1).some(l => !/^\d{1,5},\d{2}$/.test(l.text))) return;
    const net = digits(row[1]!.text), tax = digits(row[2]!.text), gross = digits(row[3]!.text);
    if (net + tax !== gross || classes.get(code[1]!) !== gross || Math.abs(net * Number(code[2]) - tax * 100) >= 50) return;
    classes.delete(code[1]!);
  }
  const branded = lines.slice(0, start).some(l => /^LIDL$/i.test(l.text));
  return { rows, total, amount, discount, storeName: branded ? "Lidl" : "Unknown store" };
}

function cleanPrefix(lines: Line[]) {
  return lines.every(l => !/€|\d[.,] ?\d{2}|\b(?:TOTAL|TOTAAL|KORTING|BANKPAS|EUR|CARTE|REMISE)\b/i.test(l.text));
}

// Some tills group products by department. The amount before promotions,
// balance due and card payment must all agree. Never discard an adjustment.
function departments(lines: Line[], width: number) {
  const start = lines.findIndex(l => l.text === "OPERATION: VENTE");
  const marker = lines.findIndex(l => /^TOTAL HORS PROMOTION\s*:?[a]?$/i.test(l.text));
  if (start < 0 || marker < start + 8 || !cleanPrefix(lines.slice(0, start))) return;
  const end = sameRow(lines[marker - 1]!, lines[marker]!) && /^\d+[.,]\d{2} EUR$/.test(lines[marker - 1]!.text) ? marker - 1 : marker;
  const pair = (index: number) => lines.slice(index, index + 2).sort(leftFirst);
  const [total, amount] = pair(end);
  const [label, count] = pair(end + 2);
  const [balance, due] = pair(end + 4);
  if (!total || !amount || !label || !count || !balance || !due
    || !/^\d{1,5}[.,]\d{2} EUR$/.test(amount.text) || due.text !== amount.text
    || label.text !== "NOMBRE D'ARTICLES" || !/^[1-9]\d?$/.test(count.text)
    || balance.text !== "RESTE A PAYER" || lines[end + 6]?.text !== "PAIEMENT"
    || ![amount, count, due].every(alignedTokens)
    || !sameRow(total, amount) || !sameRow(label, count) || !sameRow(balance, due)) return;

  const body = lines.slice(start + 1, end);
  const heading = (l: Line) => /^[A-Z]+\/[A-Z]+\.{2,}$/.test(l.text) && l.bounds.right < width / 2
    && !body.some(other => other !== l && sameRow(other, l));
  if (!body[0] || !heading(body[0])) return;
  const rows = matchItems(body.filter(l => !heading(l)), width, [0, center(amount) - center(total)]);
  if (!rows || rows.length !== Number(count.text)) return;
  let sum = 0;
  for (const { name, price } of rows) {
    if (!product(name) || !/^[A-Z] \p{L}/u.test(name.text)
      || !/^\d{1,5}[.,]\d{2} EUR$/.test(price.text)) return;
    const value = digits(price.text.split(" ")[0]!);
    if (!value) return;
    sum += value;
  }
  if (sum !== digits(amount.text.split(" ")[0]!)) return;
  const tail = lines.slice(end + 7);
  const eligible = /^(?:TR|IR) Eligible\((\d+[.,]\d{2} EUR)\)$/.exec(tail[0]?.text ?? "");
  if (eligible) {
    if (!alignedTokens(tail[0]!) || eligible[1] !== amount.text) return;
    tail.shift();
  }
  const [card, paid] = tail.slice(0, 2).sort(leftFirst);
  if (!card || !paid || card.text !== "CARTE" || paid.text !== amount.text || !alignedTokens(paid)
    || !sameRow(card, paid) || [amount, count, due, paid].some(l => l.bounds.left <= width / 2)
    || [total, label, balance, card].some(l => l.bounds.left >= width / 2)
    || total.bounds.right >= amount.bounds.left || balance.bounds.right >= due.bounds.left
    || label.bounds.right >= count.bounds.left || card.bounds.right >= paid.bounds.left
    || !/^NOMBRE D'A?RTICLES : \d+$/.test(tail[2]?.text ?? "") || !tail[2]!.text.endsWith(" " + count.text)
    || tail[3]?.text !== "VENTILATION PAR TAUX TVA") return;

  // This table prints net and tax to four decimal places. Compare in
  // ten-thousandths so independent rounding of the two parts cannot hide a mismatch.
  const [code, rate, amounts] = tail.slice(6, 9).sort(leftFirst);
  const summary = tail[10];
  if (!code || !rate || !amounts || !summary || tail[4]?.text !== "CODE TAUX TOT.HT"
    || !/^T\.?V\.?A\.? [TL]\.[IT]\.C\.?$/.test(tail[5]!.text) || !sameRow(tail[4], tail[5]!)
    || !/^\d$/.test(code.text) || !/^\d{1,2}[.,]\d{2}%$/.test(rate.text)
    || code.bounds.right >= rate.bounds.left || rate.bounds.right >= amounts.bounds.left
    || !sameRow(code, rate) || !sameRow(rate, amounts) || !alignedTokens(amounts) || !alignedTokens(rate)
    || tail[9]?.text !== "TOTAL TVA" || !sameRow(tail[9], summary) || !alignedTokens(summary)
    || summary.text !== amounts.text || tail.slice(11).some(l => /€|\b(?:EUR|CARTE|TVA|REMISE|TOTAL)\b|\d[.,] ?\d{2}/i.test(l.text))) return;
  const values = /^(\d+[.,]\d{4}) (\d+[.,]\d{4}) (\d+[.,]\d{2})$/.exec(amounts.text);
  if (!values || digits(values[3]!) !== sum) return;
  const net = digits(values[1]!), tax = digits(values[2]!);
  if (!tax || !net || net + tax !== sum * 100 || Math.abs(net * digits(rate.text.slice(0, -1)) - tax * 10000) >= 5000) return;
  const branded = lines.slice(0, start).some(l => l.text === "MONOPRIX");
  return { rows, total, amount, discount: -1, storeName: branded ? "Monoprix" : "Unknown store" };
}

export function countedTable(native: NativeReceiptOcrResult, lines: Line[], layout: "dutch" | "departments") {
  const table = layout === "dutch" ? dutch(lines, native.imageWidth) : departments(lines, native.imageWidth);
  if (!table) return;
  const { rows, total, amount, discount, storeName } = table;
  const derived = [
    ...rows.flatMap(({ name, price }) => [derivedToken(name), derivedToken(price, price.text.split(" ")[0]!)]),
    derivedToken(total, "SUMME"), derivedToken(amount, amount.text.split(" ")[0]!),
  ];
  const column = normalizedTaggedColumn(native, derived, rows);
  if (!column) return;
  if (discount >= 0) column.result.observations[discount * 2]!.basketDiscount = true;
  return { ...column, storeName };
}
