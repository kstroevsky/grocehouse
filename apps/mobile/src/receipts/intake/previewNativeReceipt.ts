import { readAndroidSavings, requiresTaggedEuroColumn, readAndroidItemPairs, requiresTotalLayout, readAndroidReceiptTotal, isKilogramCalculation, readKilogramRows, isPieceContinuation, normalizeNativeReceiptOcr, reconstructAndroidPriceColumn } from "@groceries/contracts";
import { previewReceiptPriceColumn, buildReceiptDraftFromOcrResult, isSuspectedReceiptDeposit, type ReceiptLineCandidate } from "@groceries/domain";
import type { NativeReceiptOcrResult } from "../../../modules/receipt-ocr";
import { euro, quantity } from "../../ui/displayFormatting";

export function previewNativeReceipt(native: NativeReceiptOcrResult, sessionId: string) {
  const checks = readKilogramRows(native.lines).map(({ grams, rateMinor, paidMinor, currency }) =>
    (grams / 1000).toFixed(3) + " kg × " + (rateMinor / 100).toFixed(2) + " " + currency + "/kg ≈ "
      + (paidMinor / 100).toFixed(2) + " " + currency);
  const preview = previewPurchaseRows(native, sessionId);
  const total = readAndroidReceiptTotal(native, "preview");
  let interpretation = preview.interpretation;
  if (total && !preview.rows.length) {
    interpretation += "\nCheck printed total: " + (total.minor / 100).toFixed(2) + " " + (total.currency ?? "(currency unknown)");
  }
  const savings = readAndroidSavings(native);
  if (savings) {
    const amounts = [savings.gross, ...savings.reductions].map(row => (Math.abs(row.minor) / 100).toFixed(2));
    const label = savings.kind === "basket" ? "Basket total after savings" : savings.gross.name.text + " after both discounts";
    interpretation += "\n" + label + " · " + amounts.join(" − ") + " = " + (savings.paidMinor / 100).toFixed(2)
      + " EUR (read-only). Do not subtract these again.";
  }
  const pairs = total ? readAndroidItemPairs(native).filter(p => !preview.rows.length || p.adjustment) : [];
  if (pairs.length) {
    interpretation += preview.rows.length
      ? "\nDiscount checks only. Do not subtract these again.\n"
      : "\nPossible item prices to check (read-only)\n";
    interpretation += pairs.map(({ name, price, minor, adjustment, unclearPrice }) => {
      if (unclearPrice) return name.text + " · Check price on photo";
      if (!adjustment) return name.text + " · " + price.text;
      const before = (minor - adjustment.minor) / 100;
      return name.text + " · " + before.toFixed(2) + " − " + (-adjustment.minor / 100).toFixed(2)
        + " = " + (minor / 100).toFixed(2) + " after discount";
    }).join("\n");
  }
  if (checks.length) interpretation += "\nWeight calculations to check (read-only)\n" + checks.join("\n");
  return { ...preview, interpretation };
}

function previewPurchaseRows(native: NativeReceiptOcrResult, sessionId: string) {
  const interpreted = normalizeNativeReceiptOcr(native);
  const summary = `${interpreted.result.observations.length} positioned parser observations · ${interpreted.issues.length} unresolved geometry/amount issues`;
  const parse = (result: typeof interpreted.result) => buildReceiptDraftFromOcrResult(result, `qa:${sessionId}`);
  let lines: Pick<ReceiptLineCandidate, "sequence" | "rawText" | "role" | "paidAmount" | "acquisitionQuantity">[];
  let status = interpreted.issues.length ? "manual recovery required" : "explicit review required";
  try {
    if (requiresTotalLayout(native.lines) || requiresTaggedEuroColumn(native.lines)) throw new Error("Check receipt layout and currency");
    if (native.lines.some(isKilogramCalculation)) throw new Error("Weight requires a separate paid price and EUR review");
    if (native.lines.some(isPieceContinuation)) throw new Error("Piece calculations require a separate paid price");
    lines = parse(interpreted.result).lines;
  } catch (error) {
    const failure = { interpretation: `${summary} · parser cannot reconcile receipt · ${error instanceof Error ? error.message : "manual review required"}`, rows: [] };
    try {
      const column = reconstructAndroidPriceColumn(native);
      if (!column) return failure;
      const proposed = previewReceiptPriceColumn(column.result, column.priceColumn);
      if (column.tiltedTotal !== undefined && proposed.printedTotal.minor !== column.tiltedTotal) return failure;
      lines = proposed.lines;
      const needsRecovery = !column.reviewable || lines.filter((line) => isSuspectedReceiptDeposit(line, lines)).length > 1;
      const method = column.tiltedTotal === undefined ? "price column · total" : "tilted total";
      status = `experimental ${method} ${euro(proposed.printedTotal.minor)} · ${needsRecovery
        ? "manual recovery still required" : "server review required"}`;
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
