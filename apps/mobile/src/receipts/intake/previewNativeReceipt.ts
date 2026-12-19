import { normalizeNativeReceiptOcr, reconstructAndroidPriceColumn } from "@groceries/contracts";
import { previewReceiptPriceColumn, buildReceiptDraftFromOcrResult, isSuspectedReceiptDeposit, type ReceiptLineCandidate } from "@groceries/domain";
import type { NativeReceiptOcrResult } from "../../../modules/receipt-ocr";
import { euro, quantity } from "../../ui/displayFormatting";

function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

// Diagnostic only. In a tilted photograph a large total can sit level with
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
  const sum = sums[0];
  if (sums.length !== 1 || !sum) return;
  const cards = located.filter((p) => /^kartenzahlung$/i.test(p.text)
    && p.y > sum.y && Math.abs(p.left - sum.left) < sum.height / 2);
  const card = cards[0];
  if (cards.length !== 1 || !card) return;

  const prices = located.filter(({ text, y, x }) =>
    /^\d+[,.]\d{2}\s*[AB]$/i.test(text) && y < sum.y && x > sum.right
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
  return { line: total.line, minor: Number(total.text.replace(/[,.]/, "")) };
}

export function previewNativeReceipt(native: NativeReceiptOcrResult, sessionId: string) {
  const interpreted = normalizeNativeReceiptOcr(native);
  const summary = `${interpreted.result.observations.length} positioned parser observations · ${interpreted.issues.length} unresolved geometry/amount issues`;
  const parse = (result: typeof interpreted.result) => buildReceiptDraftFromOcrResult(result, `qa:${sessionId}`);
  let lines: Pick<ReceiptLineCandidate, "sequence" | "rawText" | "role" | "paidAmount" | "acquisitionQuantity">[];
  let status = interpreted.issues.length ? "manual recovery required" : "explicit review required";
  try {
    lines = parse(interpreted.result).lines;
  } catch (error) {
    const failure = { interpretation: `${summary} · parser cannot reconcile receipt · ${error instanceof Error ? error.message : "manual review required"}`, rows: [] };
    const total = tiltedCardTotal(native);
    try {
      if (total) {
        const remaining = native.lines.filter((line) => line !== total.line);
        lines = parse(normalizeNativeReceiptOcr({ ...native, lines: remaining }).result).lines;
        if (lines.reduce((sum, line) => sum + line.paidAmount.minor, 0) !== total.minor) return failure;
        status = `experimental tilted total ${euro(total.minor)} · manual recovery still required`;
      } else {
        const column = reconstructAndroidPriceColumn(native);
        if (!column) return failure;
        const proposed = previewReceiptPriceColumn(column.result, column.priceColumn);
        lines = proposed.lines;
        const needsRecovery = !column.reviewable || lines.filter((line) => isSuspectedReceiptDeposit(line, lines)).length > 1;
        status = `experimental price column · total ${euro(proposed.printedTotal.minor)} · ${needsRecovery
          ? "manual recovery still required" : "server review required"}`;
      }
    } catch {
      return failure;
    }
  }
  const suspects: { index: number; text: string }[] = [];
  const rows = lines.map((line, index) => {
    const possibleDeposit = isSuspectedReceiptDeposit(line, lines);
    if (possibleDeposit) suspects.push({ index, text: line.rawText });
    const acquired = line.acquisitionQuantity;
    const role = possibleDeposit ? "check possible deposit" : line.role;
    const amount = role !== "stock" ? "" : acquired ? quantity(acquired.value, acquired.unit) : "quantity unknown";
    return `${line.sequence}. ${line.rawText} · ${role}${amount ? " · " + amount : ""} · ${euro(line.paidAmount.minor)}`;
  });
  return { interpretation: `${summary} · ${rows.length} provisional purchase lines · ${status}`, rows, suspect: suspects.length === 1 ? suspects[0] : undefined };
}

// One read-only second opinion. Never feed crop text or crop geometry back
// into the original observations, the purchase parser or the outbox.
export async function previewWithDepositCheck(
  native: NativeReceiptOcrResult,
  sessionId: string,
  check?: (region: number[]) => Promise<string | null>,
) {
  const preview = previewNativeReceipt(native, sessionId);
  if (!check || !("suspect" in preview) || !preview.suspect) return preview;
  const { index, text } = preview.suspect;
  const matches = native.lines.filter((line) => line.text.trim() === text);
  const corners = matches[0]?.corners;
  if (matches.length !== 1 || corners?.length !== 4) return preview;
  const [a, b, , d] = corners;
  if (!a || !b || !d || b.x <= a.x || d.y <= a.y) return preview;
  if (corners.some(({ x, y }) => !Number.isSafeInteger(x) || !Number.isSafeInteger(y)
    || x < 0 || y < 0 || x > native.imageWidth || y > native.imageHeight)) return preview;
  const region = corners.flatMap(({ x, y }) => [x, y]);
  const label = await check(region).catch(() => null);
  const hint = label?.trim().toLowerCase() === "pfandartikel"
    ? "Crop reads Pfandartikel. Verify against the image."
    : "Crop inconclusive. Verify against the image.";
  return { ...preview, rows: preview.rows.map((row, i) => i === index ? `${row} · ${hint}` : row) };
}
