import { useReducer } from "react";
import {
  fetchProductDetail,
  mapUsdaFood,
  refreshOpenPrices,
  searchUsdaFoods,
  type ProductDetail,
  type UsdaFoodCandidate,
} from "../api";

export interface ProductWorkflowState<ReturnTarget> {
  detail: ProductDetail | null;
  returnTo: ReturnTarget;
  usdaQuery: string;
  usdaCandidates: UsdaFoodCandidate[];
}

export type ProductWorkflowAction<ReturnTarget> =
  | { type: "open"; detail: ProductDetail; returnTo: ReturnTarget }
  | { type: "replace_detail"; detail: ProductDetail }
  | { type: "set_query"; query: string }
  | { type: "set_candidates"; candidates: UsdaFoodCandidate[] }
  | { type: "map_food"; detail: ProductDetail }
  | { type: "clear_detail" };

export function productWorkflowReducer<ReturnTarget>(
  state: ProductWorkflowState<ReturnTarget>,
  action: ProductWorkflowAction<ReturnTarget>,
): ProductWorkflowState<ReturnTarget> {
  if (action.type === "open") {
    return {
      detail: action.detail,
      returnTo: action.returnTo,
      usdaQuery: action.detail.product.displayName,
      usdaCandidates: [],
    };
  }
  if (action.type === "replace_detail") return { ...state, detail: action.detail };
  if (action.type === "set_query") return { ...state, usdaQuery: action.query };
  if (action.type === "set_candidates") return { ...state, usdaCandidates: action.candidates };
  if (action.type === "map_food") return { ...state, detail: action.detail, usdaCandidates: [] };
  return { ...state, detail: null };
}

export function useProductWorkflow<ReturnTarget>(args: {
  initialReturnTo: ReturnTarget;
  runBusy(work: () => Promise<void>): Promise<boolean>;
  setMessage(message: string): void;
  showProductScreen(): void;
}) {
  const [state, dispatch] = useReducer(productWorkflowReducer<ReturnTarget>, {
    detail: null,
    returnTo: args.initialReturnTo,
    usdaQuery: "",
    usdaCandidates: [],
  });

  async function openProductDetail(productId: string, returnTo: ReturnTarget) {
    await args.runBusy(async () => {
      const detail = await fetchProductDetail(productId);
      dispatch({ type: "open", detail, returnTo });
      args.showProductScreen();
    });
  }

  async function refreshProductPrices() {
    if (!state.detail) return;
    const productId = state.detail.product.id;
    await args.runBusy(async () => {
      dispatch({ type: "replace_detail", detail: await refreshOpenPrices(productId) });
      args.setMessage("Public price observations refreshed");
    });
  }

  async function searchGenericFood() {
    if (!state.detail) return;
    const productId = state.detail.product.id;
    const query = state.usdaQuery;
    await args.runBusy(async () => {
      const candidates = await searchUsdaFoods(productId, query);
      dispatch({ type: "set_candidates", candidates });
      args.setMessage(`${candidates.length} USDA food candidate${candidates.length === 1 ? "" : "s"} found`);
    });
  }

  async function selectGenericFood(candidate: UsdaFoodCandidate) {
    if (!state.detail) return;
    const productId = state.detail.product.id;
    await args.runBusy(async () => {
      dispatch({ type: "map_food", detail: await mapUsdaFood(productId, candidate.fdcId) });
      args.setMessage(`USDA mapping saved · ${candidate.description}`);
    });
  }

  return {
    productDetail: state.detail,
    productReturnScreen: state.returnTo,
    usdaQuery: state.usdaQuery,
    usdaCandidates: state.usdaCandidates,
    setUsdaQuery: (query: string) => dispatch({ type: "set_query", query }),
    setProductDetail: (detail: ProductDetail | null) => dispatch(
      detail ? { type: "replace_detail", detail } : { type: "clear_detail" },
    ),
    clearProductDetail: () => dispatch({ type: "clear_detail" }),
    openProductDetail,
    refreshProductPrices,
    searchGenericFood,
    selectGenericFood,
  };
}
