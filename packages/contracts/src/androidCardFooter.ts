import type { NativeReceiptOcrResult } from "./receiptOcr.js";

function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

// In a tilted photograph a large total can sit level with
// the last product. Test the local price-column slope against both footer
// labels before separating that total from the item rows.
function tiltedCardTotal(native: NativeReceiptOcrResult) {
  const located = native.lines.flatMap((line) => {
    const b = line.bounds;
    if (!b || b.left < 0 || b.top < 0 || b.right > native.imageWidth || b.bottom > native.imageHeight
      || b.right <= b.left || b.bottom <= b.top) return [];
    return [{ line, text: line.text.trim(), left: b.left, x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2,
      height: b.bottom - b.top, right: b.right }];
  });
  const sums = located.filter(({ text }) => /^su(?:mm|m|n)e$/i.test(text));
  if (located.some(({ text }) => /^summee$/i.test(text))) return;
  const sum = sums[0];
  if (sums.length !== 1 || !sum) return;
  const cards = located.filter((p) => /^kartenzahlung$/i.test(p.text)
    && p.y > sum.y && Math.abs(p.left - sum.left) < sum.height / 2);
  const card = cards[0];
  if (cards.length !== 1 || !card) return;

  const prices = located.filter(({ text, y, x }) =>
    /^\d+[,.] ?\d{2}\s*[AB]$/i.test(text) && y < sum.y && x > sum.right
  ).sort((a, b) => b.y - a.y).slice(0, 5);
  const slopes = prices.flatMap(({ line }) => {
    const [left, right] = line.corners ?? [];
    if (!left || !right || right.x <= left.x) return [];
    return [(right.y - left.y) / (right.x - left.x)];
  });
  if (slopes.length < 3) return;
  const height = median(prices.map((p) => p.height));
  const edge = median(prices.map((p) => p.right));
  const slope = median(slopes);
  if (Math.abs(slope) > 0.4 || prices.some((p) => Math.abs(p.right - edge) > height)) return;

  // Compare heights at a common x without moving any source boxes.
  const row = (p: typeof sum) => p.y - slope * p.x;
  const gap = row(card) - row(sum);
  if (gap < height * 0.75 || gap > height * 2 || row(prices[0]!) >= row(sum) - height / 2) return;
  const beside = (label: typeof sum) => located.filter((p) =>
    p.x > label.right && Math.abs(p.right - edge) <= height &&
    Math.abs(row(p) - row(label)) < height / 3 && /\d/.test(p.text)
  );
  const totals = beside(sum);
  const payments = beside(card);
  const total = totals[0];
  const payment = payments[0];
  if (totals.length !== 1 || payments.length !== 1 || !total || !payment
    || total.text !== payment.text || !/^\d{1,5}[,.]\d{2}$/.test(total.text)
    || total.y >= sum.y - height / 2 || total.height <= payment.height) return;
  return { sum, card, total, payment, height, edge, slope };
}

// Build a temporary parser view. Source observations, corners and the
// submission digest remain unchanged. Only the two footer prices are
// projected to the total label's horizontal position.
export function alignCardFooter(native: NativeReceiptOcrResult) {
  const match = tiltedCardTotal(native);
  if (!match) return;
  const { sum, card, total, payment, height, edge, slope } = match;
  const tax = native.lines.find((l) => l.bounds && /^steuer$/i.test(l.text)
    && l.bounds.top > card.y && l.bounds.top < card.y + 2 * height
    && Math.abs(l.bounds.left - sum.left) < height);
  const taxRate = tax?.bounds && native.lines.some((l) => l.bounds && l.bounds.top >= tax.bounds!.bottom
    && Math.abs(l.bounds.left - tax.bounds!.left) < height && /^[AB] \d{1,2}[,.]\d{2}%$/.test(l.text));
  const notices = native.lines.filter((l) => /^Sie sparen \d{1,3}% oder \d+[,.]\d{2} EUR!$/i.test(l.text));
  let referenceId: string | undefined;
  const lines = native.lines.flatMap((line) => {
    const b = line.bounds;
    const text = line.text.trim();
    const [first, second] = line.elements;
    const supported = !line.elements.length || line.elements.map((e) => e.text).join(" ") === text;
    if (!b || b.bottom > native.imageHeight) {
      // A clipped transaction reference is not a product. Require the
      // complete reference number to be located below the tax heading.
      if (!referenceId && tax?.bounds && supported && line.elements.length === 2 && first?.text === "TA-Nr"
        && second?.bounds && second.bounds.top > tax.bounds.bottom
        && second.bounds.bottom <= native.imageHeight && /^\d{6}$/.test(second.text)) {
        referenceId = line.id;
        return [];
      }
      return [line];
    }
    if (line === total.line || line === payment.line) {
      const shift = Math.round(slope * (sum.x - (b.left + b.right) / 2));
      return [{ ...line, bounds: { ...b, top: b.top + shift, bottom: b.bottom + shift } }];
    }
    // A tall vertical background glyph beyond the observed price column
    // must not be interpreted as a horizontal price.
    const [a, z] = line.corners ?? [];
    if (a && z && supported && b.bottom - b.top > 2 * height && b.left > edge + 2 * height && /^\d[A-Z]$/.test(text)
      && Math.abs(z.y - a.y) > 2 * Math.abs(z.x - a.x)) return [];
    if (supported && line.elements.length && notices.length >= 2 && /^Sie sparen \d{1,3}% pder \d+[,.]\d{2} EUR!$/i.test(text)
      && notices.some((n) => n.bounds && Math.abs(n.bounds.left - b.left) < height)) return [];
    return [line];
  });
  return { lines, referenceId, sum: sum.line, taxTop: taxRate ? tax?.bounds?.top : undefined, totalMinor: Number(total.text.replace(/[,.]/, "")) };
}
