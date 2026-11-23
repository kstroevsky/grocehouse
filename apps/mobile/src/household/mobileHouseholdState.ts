import { useRef, useState } from "react";
import type { StocktakeSession } from "@groceries/domain";
import type {
  MatchingMetrics,
  MovementItem,
  PantryItem,
  PriceHistoryItem,
  ProductOption,
  PurchaseItem,
} from "../api";
import type { OutboxRow } from "../localDb";

export function useMobileHouseholdState() {
  const [pantry, setPantry] = useState<PantryItem[]>([]);
  const [stocktake, setStocktake] = useState<StocktakeSession | null>(null);
  const [movements, setMovements] = useState<MovementItem[]>([]);
  const [purchases, setPurchases] = useState<PurchaseItem[]>([]);
  const [prices, setPrices] = useState<PriceHistoryItem[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [matchingMetrics, setMatchingMetrics] = useState<MatchingMetrics | null>(null);
  const [schema, setSchema] = useState("starting");
  const [pending, setPending] = useState(0);
  const [failedQueued, setFailedQueued] = useState(0);
  const [failedOperations, setFailedOperations] = useState<OutboxRow[]>([]);
  const refreshTail = useRef<Promise<void>>(Promise.resolve());

  return {
    pantry,
    stocktake,
    movements,
    purchases,
    prices,
    products,
    matchingMetrics,
    schema,
    pending,
    failedQueued,
    failedOperations,
    refreshTail,
    setPantry,
    setStocktake,
    setMovements,
    setPurchases,
    setPrices,
    setProducts,
    setMatchingMetrics,
    setSchema,
    setPending,
    setFailedQueued,
    setFailedOperations,
  };
}
