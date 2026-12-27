import { ANDROID_COLUMN_REVIEW_VERSION, allowsReceiptRoleReview } from "./receiptOcr.js";
import type {
  ReceiptDraft,
  ReceiptIntegrityCheck,
  ReceiptLineCandidate,
  Unit,
} from "../shared/model.js";

type UnitDimension = "count" | "mass" | "volume";

interface DecimalValue {
  coefficient: bigint;
  scale: number;
}

interface ParsedUnitPrice {
  quantityText: string;
  quantityUnit: Unit;
  unitPriceText: string;
  priceUnit: Unit;
}

const UNIT_TOKEN = "(?:stück|kg|g|l|ml|st(?:k)?|piece|pcs?)";
const UNIT_PRICE_PATTERN = new RegExp(
  `(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_TOKEN})?\\s*(?:x|×|\\*)\\s*`
    + `(\\d+(?:[.,]\\d+)?)\\s*(?:(?:€|eur)\\s*\\/?\\s*|\\/\\s*)(${UNIT_TOKEN})\\b`,
  "i",
);
const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);

function parseDecimal(value: string): DecimalValue | undefined {
  const normalized = value.replace(",", ".");
  const [whole, fractional = ""] = normalized.split(".");
  if (!whole || whole.length > 12 || fractional.length > 6) return undefined;

  return {
    coefficient: BigInt(`${whole}${fractional}`),
    scale: fractional.length,
  };
}

function normalizeUnit(value: string | undefined): Unit {
  const normalized = value?.toLowerCase();
  if (!normalized || ["st", "stk", "stück", "piece", "pc", "pcs"].includes(normalized)) {
    return "piece";
  }
  return normalized as Unit;
}

function parseUnitPrice(line: ReceiptLineCandidate): ParsedUnitPrice | undefined {
  const match = line.rawText.match(UNIT_PRICE_PATTERN);
  if (!match) return undefined;
  const [, quantityText, quantityUnitText, unitPriceText, priceUnitText] = match;
  if (!quantityText || !unitPriceText || !priceUnitText) return undefined;

  return {
    quantityText,
    quantityUnit: normalizeUnit(quantityUnitText),
    unitPriceText,
    priceUnit: normalizeUnit(priceUnitText),
  };
}

function unitDimension(unit: Unit): UnitDimension {
  if (unit === "kg" || unit === "g") return "mass";
  if (unit === "l" || unit === "ml") return "volume";
  return "count";
}

function baseUnitFactor(unit: Unit): bigint {
  if (unit === "kg" || unit === "l") return 1000n;
  return 1n;
}

function roundPositiveRatio(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

function quantityUnitPriceCheck(
  lines: ReceiptLineCandidate[],
  currency: ReceiptDraft["currency"],
): ReceiptIntegrityCheck {
  const evaluated: Array<{
    lineId: string;
    quantity: number;
    quantityUnit: Unit;
    unitPriceMajor: number;
    priceUnit: Unit;
    expectedMinor: number;
    actualMinor: number;
  }> = [];
  const mismatches: string[] = [];
  const invalidUnits: Array<{ lineId: string; quantityUnit: Unit; priceUnit: Unit }> = [];
  const invalidValues: Array<{ lineId: string; quantity: string; unitPriceMajor: string }> = [];
  const invalidAmounts: Array<{ lineId: string; amountMinor: number; currency: string }> = [];
  const unverifiedLineIds: string[] = [];

  for (const line of lines) {
    if (line.role !== "stock" || line.paidAmount.minor < 0) continue;

    const parsed = parseUnitPrice(line);
    if (!parsed) {
      unverifiedLineIds.push(line.id);
      continue;
    }

    const quantity = parseDecimal(parsed.quantityText);
    const unitPrice = parseDecimal(parsed.unitPriceText);
    if (!quantity || !unitPrice || quantity.coefficient <= 0n) {
      invalidValues.push({
        lineId: line.id,
        quantity: parsed.quantityText,
        unitPriceMajor: parsed.unitPriceText,
      });
      continue;
    }

    if (unitDimension(parsed.quantityUnit) !== unitDimension(parsed.priceUnit)) {
      invalidUnits.push({
        lineId: line.id,
        quantityUnit: parsed.quantityUnit,
        priceUnit: parsed.priceUnit,
      });
      continue;
    }

    const numerator = quantity.coefficient
      * baseUnitFactor(parsed.quantityUnit)
      * unitPrice.coefficient
      * 100n;
    const denominator = 10n ** BigInt(quantity.scale)
      * baseUnitFactor(parsed.priceUnit)
      * 10n ** BigInt(unitPrice.scale);
    const expectedMinorExact = roundPositiveRatio(numerator, denominator);
    if (expectedMinorExact > MAX_SAFE_MINOR) {
      invalidValues.push({
        lineId: line.id,
        quantity: parsed.quantityText,
        unitPriceMajor: parsed.unitPriceText,
      });
      continue;
    }

    const expectedMinor = Number(expectedMinorExact);
    evaluated.push({
      lineId: line.id,
      quantity: Number(quantity.coefficient) / (10 ** quantity.scale),
      quantityUnit: parsed.quantityUnit,
      unitPriceMajor: Number(unitPrice.coefficient) / (10 ** unitPrice.scale),
      priceUnit: parsed.priceUnit,
      expectedMinor,
      actualMinor: line.paidAmount.minor,
    });

    if (line.paidAmount.currency !== currency || !Number.isSafeInteger(line.paidAmount.minor)) {
      invalidAmounts.push({
        lineId: line.id,
        amountMinor: line.paidAmount.minor,
        currency: line.paidAmount.currency,
      });
    } else if (expectedMinorExact - BigInt(line.paidAmount.minor) > 1n
      || BigInt(line.paidAmount.minor) - expectedMinorExact > 1n) {
      mismatches.push(line.id);
    }
  }

  if (mismatches.length > 0 || invalidUnits.length > 0 || invalidValues.length > 0 || invalidAmounts.length > 0) {
    return {
      rule: "quantity_unit_price",
      state: "fail",
      message: "At least one line has incompatible units, invalid values, or a quantity × unit-price mismatch",
      evidence: { evaluated, mismatches, invalidUnits, invalidValues, invalidAmounts, unverifiedLineIds },
    };
  }

  if (evaluated.length === 0 || unverifiedLineIds.length > 0) {
    return {
      rule: "quantity_unit_price",
      state: "insufficient_evidence",
      message: evaluated.length === 0
        ? "No stock line contains enough compatible quantity and unit-price evidence to evaluate"
        : "Some stock lines do not contain enough quantity and unit-price evidence to evaluate",
      evidence: { evaluated, unverifiedLineIds },
    };
  }

  return {
    rule: "quantity_unit_price",
    state: "pass",
    message: "All stock-line quantity × unit-price calculations match their amounts",
    evidence: { evaluated },
  };
}

export function receiptLineSumCheck(draft: Pick<ReceiptDraft, "currency" | "printedTotal"> & {
  lines: readonly Pick<ReceiptLineCandidate, "id" | "role" | "paidAmount">[];
}): ReceiptIntegrityCheck {
  const invalidLines = draft.lines
    .filter((line) => (
      !Number.isSafeInteger(line.paidAmount.minor)
      || line.paidAmount.currency !== draft.currency
    ))
    .map((line) => ({
      lineId: line.id,
      amountMinor: line.paidAmount.minor,
      currency: line.paidAmount.currency,
    }));
  if (draft.currency !== "EUR" || invalidLines.length > 0) {
    return {
      rule: "item_sum",
      state: "fail",
      message: "Receipt lines contain invalid minor-unit amounts or currencies",
      evidence: {
        invalidLines,
        currency: draft.currency,
      },
    };
  }

  const unclassifiedLines = draft.lines.filter((line) => line.role === "other");
  if (unclassifiedLines.length > 0) {
    return {
      rule: "item_sum",
      state: "insufficient_evidence",
      message: "The receipt contains unclassified lines whose effect on the total is unknown",
      evidence: { unclassifiedLineIds: unclassifiedLines.map((line) => line.id) },
    };
  }

  // German VAT breakdowns describe tax already included in item prices. Tender and total rows are summaries.
  const additiveLines = draft.lines.filter((line) => (
    line.role === "stock"
    || line.role === "discount"
    || line.role === "deposit"
    || line.role === "bag"
  ));
  if (additiveLines.length === 0) {
    return {
      rule: "item_sum",
      state: "insufficient_evidence",
      message: "No additive receipt lines are available to compare with the printed total",
    };
  }

  const computedMinorExact = additiveLines.reduce(
    (sum, line) => sum + BigInt(line.paidAmount.minor),
    0n,
  );
  if (computedMinorExact > MAX_SAFE_MINOR || computedMinorExact < -MAX_SAFE_MINOR) {
    return {
      rule: "item_sum",
      state: "fail",
      message: "The receipt line sum exceeds the safe integer range",
      evidence: {
        computedMinorExact: computedMinorExact.toString(),
        includedLineIds: additiveLines.map((line) => line.id),
      },
    };
  }

  const computedMinor = Number(computedMinorExact);
  if (draft.printedTotal === null) {
    return {
      rule: "item_sum",
      state: "insufficient_evidence",
      message: "Receipt line sum is available, but the printed total is missing",
      evidence: {
        computedMinor,
        includedLineIds: additiveLines.map((line) => line.id),
        excludedLineIds: draft.lines
          .filter((line) => !additiveLines.includes(line))
          .map((line) => line.id),
      },
    };
  }
  if (
    draft.printedTotal.currency !== draft.currency
    || !Number.isSafeInteger(draft.printedTotal.minor)
    || draft.printedTotal.minor < 0
  ) {
    return {
      rule: "item_sum",
      state: "fail",
      message: "Printed total contains an invalid minor-unit amount or currency",
      evidence: {
        computedMinor,
        currency: draft.currency,
        printedTotalMinor: draft.printedTotal.minor,
        printedTotalCurrency: draft.printedTotal.currency,
      },
    };
  }
  const matches = computedMinor === draft.printedTotal.minor;
  return {
    rule: "item_sum",
    state: matches ? "pass" : "fail",
    message: matches
      ? "Receipt line sum matches the printed total"
      : "Receipt line sum differs from the printed total",
    evidence: {
      computedMinor,
      printedTotalMinor: draft.printedTotal.minor,
      includedLineIds: additiveLines.map((line) => line.id),
      excludedLineIds: draft.lines
        .filter((line) => !additiveLines.includes(line))
        .map((line) => line.id),
    },
  };
}

export function evaluateReceiptIntegrity(draft: ReceiptDraft): ReceiptIntegrityCheck[] {
  const missing: string[] = [];
  if (typeof draft.storeName !== "string" || !draft.storeName.trim()) missing.push("storeName");
  if (typeof draft.purchasedAt !== "string" || !Number.isFinite(new Date(draft.purchasedAt).getTime())) {
    missing.push("purchasedAt");
  }
  if (typeof draft.parser?.provider !== "string" || !draft.parser.provider.trim()) missing.push("parser.provider");
  if (typeof draft.parser?.version !== "string" || !draft.parser.version.trim()) missing.push("parser.version");

  const requiredPresence: ReceiptIntegrityCheck = missing.length === 0
    ? {
        rule: "required_presence",
        state: "pass",
        message: "Required receipt fields are present",
      }
    : {
        rule: "required_presence",
        state: "fail",
        message: "Required receipt fields are missing",
        evidence: { missing },
      };

  const receiptTotal: ReceiptIntegrityCheck = draft.printedTotal === null
    ? {
        rule: "receipt_total",
        state: "insufficient_evidence",
        message: "Printed receipt total is missing",
      }
    : draft.currency === "EUR"
      && Number.isSafeInteger(draft.printedTotal.minor)
      && draft.printedTotal.minor >= 0
      && draft.printedTotal.currency === draft.currency
      ? {
        rule: "receipt_total",
        state: "pass",
        message: "Printed receipt total is structurally valid",
        evidence: { printedTotalMinor: draft.printedTotal.minor, currency: draft.printedTotal.currency },
      }
      : {
        rule: "receipt_total",
        state: "fail",
        message: "Printed receipt total is structurally invalid",
        evidence: { printedTotalMinor: draft.printedTotal.minor, currency: draft.printedTotal.currency },
      };

  return [
    requiredPresence,
    receiptTotal,
    receiptLineSumCheck(draft),
    quantityUnitPriceCheck(draft.lines, draft.currency),
  ];
}

function lineIdsFromEvidence(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    if (typeof entry === "object" && entry !== null && "lineId" in entry) {
      const lineId = entry.lineId;
      return typeof lineId === "string" ? [lineId] : [];
    }
    return [];
  });
}

export function receiptIntegrityReviewLineIds(checks: readonly ReceiptIntegrityCheck[]): string[] {
  const lineIds = new Set<string>();
  for (const check of checks) {
    if (check.state !== "fail" || !check.evidence) continue;
    const evidenceKeys = check.rule === "quantity_unit_price"
      ? ["mismatches", "invalidUnits", "invalidValues", "invalidAmounts"]
      : check.rule === "item_sum"
        ? ["invalidLines"]
        : [];
    for (const key of evidenceKeys) {
      for (const lineId of lineIdsFromEvidence(check.evidence[key])) lineIds.add(lineId);
    }
  }
  return [...lineIds];
}

export type ReceiptLineApprovalState =
  | "confirmed"
  | "ready"
  | "requires_review"
  | "unresolved_evidence";

export function receiptIntegrityAllowsCompletion(checks: readonly ReceiptIntegrityCheck[]): boolean {
  return checks.every((check) => (
    !["required_presence", "receipt_total", "item_sum"].includes(check.rule)
    || check.state === "pass"
  ));
}

// The reviewer must explicitly choose a count. Keep the full editor for
// measured goods, package evidence and lines with number or unit hints.
export function canVerifySingleReceiptItem(parserVersion: string, line: ReceiptLineCandidate): boolean {
  return (parserVersion === ANDROID_COLUMN_REVIEW_VERSION || allowsReceiptRoleReview(parserVersion))
    && line.role === "stock" && line.confirmationState !== "confirmed"
    && !line.acquisitionQuantity && !line.packageQuantity && line.explicitCount === undefined
    && line.confidence !== 1 && line.paidAmount.minor > 0
    && line.priceBasis?.kind === "line"
    && !/[0-9*/×]|\b(?:kg|g|mg|ml|cl|l|liter|gramm|gewicht|lose|stück|stk|st|x)\b/iu.test(line.rawText);
}

// Only unchanged, independently located prices awaiting a human check
// may share a save. Other review reasons keep their individual controls.
export function repeatPriceCandidates(draft: ReceiptDraft): ReceiptLineCandidate[] {
  if (draft.parser.provider !== "android-mlkit-latin"
    || !(draft.parser.version === ANDROID_COLUMN_REVIEW_VERSION || allowsReceiptRoleReview(draft.parser.version))
    || (draft.duplicateReview && draft.duplicateReview.state !== "clear" && draft.duplicateReview.state !== "distinct_purchase")) return [];
  const checks = evaluateReceiptIntegrity(draft);
  if (!receiptIntegrityAllowsCompletion(checks)) return [];
  const disputed = new Set(receiptIntegrityReviewLineIds(checks));
  const locations = new Map<string, number>();
  function priceLocation(line: ReceiptLineCandidate) {
    const box = line.sourceRegion?.price;
    return box && box.page === 0 ? [box.x, box.y, box.width, box.height].join(",") : "";
  }
  for (const line of draft.lines) {
    const key = priceLocation(line);
    if (key) locations.set(key, (locations.get(key) ?? 0) + 1);
  }
  return draft.lines.filter((line) => (line.role === "stock" || line.role === "deposit")
    && line.confirmationState !== "confirmed" && line.paidAmount.minor > 0
    && line.confidence !== undefined && line.confidence < 0.4 && !disputed.has(line.id)
    && line.sourceRegion?.page === 0 && locations.get(priceLocation(line)) === 1);
}

export function receiptLineApprovalState(
  draft: ReceiptDraft,
  line: ReceiptLineCandidate,
): ReceiptLineApprovalState {
  if (line.confirmationState === "confirmed") return "confirmed";

  const checks = evaluateReceiptIntegrity(draft);
  if (receiptIntegrityReviewLineIds(checks).includes(line.id)) return "requires_review";
  if ((draft.parser.version === ANDROID_COLUMN_REVIEW_VERSION || allowsReceiptRoleReview(draft.parser.version))
    && line.confidence !== 1) return "requires_review";
  if (line.role === "stock" && line.confidence !== undefined && line.confidence < 0.4) {
    return "requires_review";
  }

  if (line.role === "stock") {
    if (!line.productId || !line.acquisitionQuantity || !line.priceBasis) return "unresolved_evidence";
    return "ready";
  }

  if (line.role === "other") return "unresolved_evidence";
  return receiptIntegrityAllowsCompletion(checks) ? "ready" : "unresolved_evidence";
}
