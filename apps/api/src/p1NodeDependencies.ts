import { randomUUID } from "node:crypto";
import { createLocalHouseholdTransferStore } from "./household/householdTransferStore.js";
import { extractReceiptFromImage, receiptOcrIdentity } from "./ocr/receiptOcr.js";
import type { P1RouteDependencies, P1RouteDependencyOverrides } from "./p1.js";
import { createLocalReceiptMediaStore } from "./receipts/receiptMediaStore.js";

export function createNodeP1RouteDependencies(
  overrides: P1RouteDependencyOverrides = {},
): P1RouteDependencies {
  return {
    ...overrides,
    receiptExtractor: overrides.receiptExtractor ?? extractReceiptFromImage,
    receiptExtractorIdentity: overrides.receiptExtractorIdentity ?? receiptOcrIdentity,
    receiptMediaStore: overrides.receiptMediaStore ?? createLocalReceiptMediaStore(),
    householdTransferStore: overrides.householdTransferStore ?? createLocalHouseholdTransferStore(),
    processingOwner: overrides.processingOwner ?? randomUUID(),
  };
}
