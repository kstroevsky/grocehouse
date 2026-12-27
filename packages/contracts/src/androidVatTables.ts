import { matchItems, product } from "./androidCountedTables.js";
import { alignedTokens } from "./androidKilograms.js";
import { center, derivedToken, height, normalizedTaggedColumn, sameRow } from "./androidReceiptTotal.js";
import type { NativeReceiptOcrResult } from "./receiptOcr.js";

type Token = NativeReceiptOcrResult["lines"][number];
type Line = Token & { bounds: NonNullable<Token["bounds"]> };
const leftFirst = (a: Line, b: Line) => a.bounds.left - b.bounds.left;
const cents = (text: string) => Number(text.replace(/[.,]/, ""));
const euro = /^\d{1,5}\.\d{2} €$/;

// A table row needs distinct cells with consistent text and geometry.
function intact(row: Line[]) {
  return row.every((cell, i) => alignedTokens(cell) && sameRow(row[0]!, cell)
    && (!i || row[i - 1]!.bounds.right < cell.bounds.left));
}

function outsideTable(lines: Line[]) {
  return lines.every(l => !/€|^CARTE\b|\b(?:EUR|TOTAL|REMISE|AVOIR|ESPECES)\b|(?:^|\s)[+−-]?\d+[.,] ?\d{2}(?:\s|$)/i.test(l.text));
}

// Validate the complete net/VAT/gross table and the independent totals.
// A separator between class and rate may occupy a separate OCR box.
function vatGroups(lines: Line[], due: number) {
  const groups = new Map<string, number>();
  let netSum = 0, vatSum = 0;
  for (let i = 0; i < lines.length;) {
    const cells = lines.slice(i, i + 4).sort(leftFirst);
    if (cells[0]?.text.endsWith(" /")) cells.push(...lines.slice(i + 4, i + 5));
    cells.sort(leftFirst);
    if (!intact(cells)) return;
    const amounts = cells.slice(-3);
    if (amounts.length !== 3 || !amounts.every(l => euro.test(l.text))) return;
    const [net, tax, gross] = amounts.map(l => cents(l.text.slice(0, -2)));
    if (!net || !tax || !gross || net + tax !== gross) return;
    i += cells.length;
    const label = cells.slice(0, -3).map(l => l.text).join(" ");
    if (label === "TOTAL TVA") {
      if (i !== lines.length || groups.size < 2 || netSum !== net || vatSum !== tax || gross !== due) return;
      return groups;
    }
    const match = /^(\d{2}) \/ (\d{1,2}\.\d{2})$/.exec(label);
    if (!match || groups.has(match[1]!)) return;
    const rate = cents(match[2]!);
    if (Math.abs(gross * rate - tax * (10000 + rate)) * 2 >= 10000 + rate) return;
    groups.set(match[1]!, gross);
    netSum += net;
    vatSum += tax;
  }
}

// Numeric VAT suffixes are never quantities. Keep separate suffix boxes
// out of the charge column and require unique same-row ownership.
function codedRows(lines: Line[], width: number) {
  const countIndex = lines.findIndex(l => /^\d{1,2} Article\(s\)$/.test(l.text));
  const cardIndex = lines.findIndex(l => l.text === "CB SANS CONTACT VX");
  const stop = lines.findIndex(l => l.text === "TOTAL TVA");
  if (countIndex < 0 || cardIndex < 0 || stop < 0) return;
  const total = lines.find(l => l.text === "TOTAL" && sameRow(l, lines[countIndex]!));
  if (!total) return;
  const end = lines.findIndex(l => sameRow(l, total));
  const summary = lines.slice(end, end + 3).sort(leftFirst);
  const payment = lines.slice(end + 3, end + 6).sort(leftFirst);
  const [label, count, amount] = summary;
  const [card, currency, paid] = payment;
  if (label !== total || !count || count !== lines[countIndex] || !amount || !intact(summary)
    || !card || card !== lines[cardIndex] || currency?.text !== "EUR" || !paid || !intact(payment)
    || amount.bounds.left <= width / 2 || paid.bounds.left <= width / 2
    || Math.abs(amount.bounds.right - paid.bounds.right) > height(amount)
    || !euro.test(paid.text) || !/^\d{1,5}\.\d{2} [€e]$/.test(amount.text)
    || amount.text.slice(0, -2) !== paid.text.slice(0, -2)) return;
  const due = cents(paid.text.slice(0, -2));
  const footer = lines.findIndex((l, i) => i > stop && !sameRow(l, lines[stop]!));
  if (footer < 0 || !outsideTable(lines.slice(footer))) return;
  const counts = lines.slice(footer).filter(l => /^Nbre de lignes de vente ticket:/.test(l.text));
  const size = Number(count.text.split(" ")[0]);
  if (counts.length !== 1 || !alignedTokens(counts[0]!) || counts[0]!.text !== "Nbre de lignes de vente ticket: " + size) return;
  const classes = vatGroups(lines.slice(end + 6, footer), due);
  if (!classes) return;

  const before = lines.slice(0, end);
  const firstPrice = before.find(l => l.bounds.left > width / 2 && /^\d+\.\d{2}/.test(l.text));
  if (!firstPrice) return;
  const start = before.findIndex(l => sameRow(l, firstPrice));
  if (!outsideTable(before.slice(0, start))) return;
  const body = before.slice(start);
  const tags = body.filter(l => l.bounds.left > width / 2 && /^\d{2}$/.test(l.text));
  const rows = matchItems(body.filter(l => !tags.includes(l)), width, [0, center(amount) - center(total)]);
  if (!rows || rows.length !== size) return;
  const used = new Set<Line>();
  let clipped: { prefix: string; minor: number } | undefined;
  let sum = 0;
  for (const item of rows) {
    const { name, price } = item;
    if (!product(name) || !sameRow(name, price)) return;
    const match = /^(\d{1,5}\.\d{2})(?: ([€e]))?(?: (\d{1,2}))?$/.exec(price.text);
    const nearby = tags.filter(t => sameRow(price, t));
    const separate = nearby[0];
    if (!match || nearby.length > 1 || (separate && (match[3] || used.has(separate)
      || !intact([price, separate]) || !sameRow(separate, name)))) return;
    if (separate) used.add(separate);
    const code = separate?.text ?? match[3];
    const minor = cents(match[1]!);
    if (!minor || !code || Math.abs((separate ?? price).bounds.right - paid.bounds.right) > height(price)) return;
    if (code.length === 1) {
      if (clipped || !match[2]) return;
      clipped = { prefix: code, minor };
    } else {
      const remaining = classes.get(code);
      if (!remaining || remaining < minor) return;
      classes.set(code, remaining - minor);
    }
    sum += minor;
    item.price = derivedToken(price, match[1]!);
    if (code.length === 1) item.price.confidence = 0;
  }
  // With one clipped suffix, exactly one VAT group must remain open and
  // match the full printed charge. Never derive a price from a residual.
  const open = [...classes].filter(([, value]) => value !== 0);
  if (used.size !== tags.length || sum !== due || open.length !== (clipped ? 1 : 0)
    || (clipped && (!open[0]![0].startsWith(clipped.prefix) || open[0]![1] !== clipped.minor))) return;
  const branded = before.slice(0, start).some(l => l.text === "MARCHE U");
  return { rows, total, amount: derivedToken(amount, amount.text.slice(0, -2)), storeName: branded ? "Marché U" : "Unknown store" };
}

// A full pre-discount total, repeated total, balance, card payment and VAT
// gross must agree. Only a currency suffix may be unclear, never a digit.
function balanceRows(lines: Line[], width: number) {
  const served = lines.findIndex(l => /^Vous avez été servi\(e\) par \p{L}+$/iu.test(l.text));
  const marker = lines.findIndex(l => l.text === "TOTAL HORS AVANTAGES");
  if (served < 1 || marker < served + 7 || !outsideTable(lines.slice(0, served).filter(l =>
    !/^Tél\. [\d. ]+$/.test(l.text)))) return;
  const end = lines.findIndex(l => sameRow(lines[marker]!, l));
  const section = lines.slice(served + 1, end);
  const headings = section.filter(l => /^[A-Z0]+\/[A-Z0]+\.+$/.test(l.text));
  if (headings.some(l => l.bounds.left >= width / 2 || section.some(x => x !== l && sameRow(x, l)))) return;
  const tail = lines.slice(end);
  const pair = (i: number) => tail.slice(i, i + 2).sort(leftFirst);
  const [before, gross] = pair(0), [label, count] = pair(2), [total, amount] = pair(4);
  const [balance, due] = pair(6), [card, paid] = pair(9), [change, zero] = pair(11);
  if (!before || !gross || !label || !count || !total || !amount || !balance || !due || !card || !paid || !change || !zero
    || before !== lines[marker] || !/^NOMBRE D' ?ARTICLES:$/.test(label.text) || !/^[1-9]\d?$/.test(count.text)
    || !/^Tota[l1]$/.test(total.text) || balance.text !== "RESTE A PAYER" || tail[8]?.text !== "PAIEMENT"
    || card.text !== "CB EMV" || change.text !== "Rendu (ESPECES)" || zero.text !== "0,00€"
    || ![0, 2, 4, 6, 9, 11].every(i => intact(pair(i)))
    || [amount, paid, due, zero].some(l => l.bounds.left <= width / 2)
    || !/^\d{1,5},\d{2}€$/.test(amount.text) || gross.text !== amount.text || due.text !== amount.text
    || paid.text.replace(/e$/, "€") !== amount.text || count.bounds.left <= width / 2 || gross.bounds.left <= width / 2) return;
  const rows = matchItems(section.filter(l => !headings.includes(l)), width, [0, center(due) - center(balance)]);
  if (!rows || rows.length !== Number(count.text)) return;
  let sum = 0, unclear = 0;
  for (const item of rows) {
    const match = /^(\d{1,5}, ?\d{2})([€#])$/.exec(item.price.text);
    if (!match || !product(item.name)) return;
    if (match[2] === "#") unclear++;
    const text = match[1]!.replace(" ", "");
    if (!cents(text)) return;
    sum += cents(text);
    item.price = derivedToken(item.price, text);
    if (match[2] === "#") item.price.confidence = 0;
  }
  if (unclear > 1 || sum !== cents(amount.text.slice(0, -1)) || tail[13]?.text !== "Vente à emporter") return;

  const titles = pair(14);
  const vat = tail.slice(16, 20).sort(leftFirst);
  const [rate, net, tax, full] = vat;
  const summary = tail.slice(20, 23).sort(leftFirst);
  if (titles[0]?.text !== "TVA" || !/^H\.[TL]\. [TL]\.V\.A\.$/.test(titles[1]?.text ?? "")
    || !sameRow(titles[0], titles[1]!) || !rate || !net || !tax || !full || !intact(vat)
    || rate.text !== "TVA 5.50 5,5%" || !/^\d+,\d{2}$/.test(net.text) || !/^\d+,\d{2}$/.test(tax.text)
    || full.text + "€" !== amount.text || cents(net.text) + cents(tax.text) !== sum
    || Math.abs(cents(net.text) * 55 - cents(tax.text) * 1000) >= 500
    || !intact(summary) || summary[0]?.text !== "Total TVA"
    || summary[1]?.text !== net.text + " " + tax.text || summary[2]?.text !== full.text) return;
  const footer = tail.slice(23);
  const counts = footer.filter(l => /Article\(s\)/i.test(l.text));
  if (counts.length !== 1 || !alignedTokens(counts[0]!) || counts[0]!.text !== count.text + " Article(s)" || !outsideTable(footer)) return;
  const branded = lines.slice(0, served).some(l => l.text === "NATURALIA");
  return { rows, total, amount: derivedToken(amount, amount.text.slice(0, -1)), storeName: branded ? "Naturalia" : "Unknown store" };
}

export function vatTable(native: NativeReceiptOcrResult, lines: Line[], layout: "vatCodes" | "vatBalance") {
  const table = layout === "vatCodes" ? codedRows(lines, native.imageWidth) : balanceRows(lines, native.imageWidth);
  if (!table) return;
  const { rows, total, amount, storeName } = table;
  const derived = [
    ...rows.flatMap(({ name, price }) => [derivedToken(name), price]),
    derivedToken(total, "SUMME"), amount,
  ];
  const column = normalizedTaggedColumn(native, derived, rows);
  if (column) return { ...column, storeName };
}
