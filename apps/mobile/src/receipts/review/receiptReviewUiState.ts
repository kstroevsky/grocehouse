import { useMemo, useState } from "react";
import type { ProductOption, ReviewDraft } from "../../api";
import { isUnresolvedProductId } from "../../ui/displayFormatting";

export function receiptReviewProductOptions(
  products: readonly ProductOption[],
  draft: ReviewDraft | null,
): ProductOption[] {
  const options = new Map(products.map((product) => [product.id, product]));
  for (const line of draft?.lines ?? []) {
    if (line.role !== "stock" || !line.productId || isUnresolvedProductId(line.productId)) continue;
    if (!options.has(line.productId)) {
      options.set(line.productId, {
        id: line.productId,
        kind: "packaged",
        displayName: line.rawText,
      });
    }
  }
  return [...options.values()];
}

export function nextReceiptReviewMatchState(currentLineId: string | null, lineId: string) {
  return {
    matchingLineId: currentLineId === lineId ? null : lineId,
    productSearch: "",
  };
}

export function useReceiptReviewUiState(
  products: readonly ProductOption[],
  draft: ReviewDraft | null,
) {
  const [showProductMatching, setShowProductMatching] = useState(false);
  const [matchingLineId, setMatchingLineId] = useState<string | null>(null);
  const [productSearch, setProductSearch] = useState("");
  const productOptions = useMemo(() => receiptReviewProductOptions(products, draft), [products, draft]);

  return {
    productOptions,
    showProductMatching,
    matchingLineId,
    productSearch,
    setMatchingLineId,
    setProductSearch,
    toggleProductMatching: () => setShowProductMatching((shown) => !shown),
    toggleMatch: (lineId: string) => {
      setMatchingLineId((current) => nextReceiptReviewMatchState(current, lineId).matchingLineId);
      setProductSearch("");
    },
  };
}
