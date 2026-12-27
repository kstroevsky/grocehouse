import type { ManualProductFieldCommand } from "@groceries/contracts";
import { useReducer, useRef } from "react";
import {
  fetchProductDetail,
  mapUsdaFood,
  refreshOpenPrices,
  refreshWebProductFacts,
  saveManualProductField,
  searchUsdaFoods,
  type ManualProductFieldEdit,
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
  | { type: "replace_detail"; detail: ProductDetail; expectedProductId?: string }
  | { type: "set_query"; query: string }
  | { type: "set_candidates"; candidates: UsdaFoodCandidate[]; expectedProductId?: string }
  | { type: "map_food"; detail: ProductDetail; expectedProductId?: string }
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
  if (action.type === "replace_detail") {
    if (action.expectedProductId && state.detail?.product.id !== action.expectedProductId) return state;
    return { ...state, detail: action.detail };
  }
  if (action.type === "set_query") return { ...state, usdaQuery: action.query };
  if (action.type === "set_candidates") {
    if (action.expectedProductId && state.detail?.product.id !== action.expectedProductId) return state;
    return { ...state, usdaCandidates: action.candidates };
  }
  if (action.type === "map_food") {
    if (action.expectedProductId && state.detail?.product.id !== action.expectedProductId) return state;
    return { ...state, detail: action.detail, usdaCandidates: [] };
  }
  return { ...state, detail: null };
}

export interface ProductRequestTracker {
  begin(): number;
  invalidate(): void;
  isCurrent(request: number): boolean;
}

export function createProductRequestTracker(): ProductRequestTracker {
  let generation = 0;
  return {
    begin() {
      generation += 1;
      return generation;
    },
    invalidate() {
      generation += 1;
    },
    isCurrent(request) {
      return generation === request;
    },
  };
}

export async function resolveCurrentProductRequest<Result>(
  tracker: ProductRequestTracker,
  request: number,
  load: () => Promise<Result>,
  isContextCurrent: () => boolean = () => true,
): Promise<{ current: true; value: Result } | { current: false }> {
  try {
    const value = await load();
    return tracker.isCurrent(request) && isContextCurrent()
      ? { current: true, value }
      : { current: false };
  } catch (reason) {
    if (tracker.isCurrent(request) && isContextCurrent()) throw reason;
    return { current: false };
  }
}

export function useProductWorkflow<ReturnTarget>(args: {
  initialReturnTo: ReturnTarget;
  nextOperationId(prefix: string): string;
  runBusy(work: () => Promise<void>): Promise<boolean>;
  setMessage(message: string): void;
  isReturnTargetCurrent(returnTo: ReturnTarget): boolean;
  showProductScreen(): void;
}) {
  const [state, dispatch] = useReducer(productWorkflowReducer<ReturnTarget>, {
    detail: null,
    returnTo: args.initialReturnTo,
    usdaQuery: "",
    usdaCandidates: [],
  });
  const requestTrackerRef = useRef<ProductRequestTracker | null>(null);
  if (!requestTrackerRef.current) requestTrackerRef.current = createProductRequestTracker();
  const requestTracker = requestTrackerRef.current;
  const usdaQueryRef = useRef(state.usdaQuery);
  usdaQueryRef.current = state.usdaQuery;

  async function openProductDetail(productId: string, returnTo: ReturnTarget) {
    const request = requestTracker.begin();
    await args.runBusy(async () => {
      const result = await resolveCurrentProductRequest(
        requestTracker,
        request,
        () => fetchProductDetail(productId),
        () => args.isReturnTargetCurrent(returnTo),
      );
      if (!result.current) return;
      usdaQueryRef.current = result.value.product.displayName;
      dispatch({ type: "open", detail: result.value, returnTo });
      args.showProductScreen();
    });
  }

  async function refreshProductPrices() {
    if (!state.detail) return;
    const productId = state.detail.product.id;
    const request = requestTracker.begin();
    await args.runBusy(async () => {
      const result = await resolveCurrentProductRequest(requestTracker, request, () => refreshOpenPrices(productId));
      if (!result.current) return;
      dispatch({ type: "replace_detail", detail: result.value, expectedProductId: productId });
      args.setMessage("Public price observations refreshed");
    });
  }

  async function refreshProductWebFacts() {
    if (!state.detail) return;
    const productId = state.detail.product.id;
    const request = requestTracker.begin();
    await args.runBusy(async () => {
      const result = await resolveCurrentProductRequest(
        requestTracker,
        request,
        () => refreshWebProductFacts(productId),
      );
      if (!result.current) return;
      dispatch({ type: "replace_detail", detail: result.value.detail, expectedProductId: productId });
      const references = result.value.references ?? [];
      args.setMessage(references.length
        ? "Unverified web references. Check the package before entering facts.\n" +
          references.map(ref => ref.url + (ref.sourceDate ? " · " + ref.sourceDate : "")).join("\n")
        : "No matching web reference found");
    });
  }

  // Keep the original key and event time across an uncertain online response.
  const retries = useRef(new Map<string, { fingerprint: string; command: ManualProductFieldCommand }>());
  async function saveManualProductFact(field: ManualProductFieldEdit): Promise<boolean> {
    if (!state.detail) return false;
    const productId = state.detail.product.id;
    const fingerprint = JSON.stringify([productId, field]);
    const prior = retries.current.get(field.fieldName);
    const command = prior?.fingerprint === fingerprint ? prior.command : {
      ...field, operationId: args.nextOperationId("product-field"), eventAt: new Date().toISOString(),
    };
    retries.current.set(field.fieldName, { fingerprint, command });
    const request = requestTracker.begin();
    let applied = false;
    const succeeded = await args.runBusy(async () => {
      const result = await resolveCurrentProductRequest(
        requestTracker, request, () => saveManualProductField(productId, command),
      );
      if (!result.current) return;
      const { detail, receipt } = result.value;
      dispatch({ type: "replace_detail", detail, expectedProductId: productId });
      if (!receipt || receipt.revision !== detail.manualRevisions?.[field.fieldName]) {
        throw new Error("A newer correction is available. Review it before editing again.");
      }
      retries.current.delete(field.fieldName);
      applied = true;
      const label = field.fieldName === "nutriments" ? "Nutrition" : field.fieldName[0].toUpperCase() + field.fieldName.slice(1);
      args.setMessage(`${label} saved`);
    });
    return succeeded && applied;
  }

  async function searchGenericFood() {
    if (!state.detail) return;
    const productId = state.detail.product.id;
    const query = state.usdaQuery;
    const request = requestTracker.begin();
    await args.runBusy(async () => {
      const result = await resolveCurrentProductRequest(
        requestTracker,
        request,
        () => searchUsdaFoods(productId, query),
      );
      if (!result.current || usdaQueryRef.current !== query) return;
      dispatch({ type: "set_candidates", candidates: result.value, expectedProductId: productId });
      args.setMessage(`${result.value.length} USDA food candidate${result.value.length === 1 ? "" : "s"} found`);
    });
  }

  async function selectGenericFood(candidate: UsdaFoodCandidate) {
    if (!state.detail) return;
    const productId = state.detail.product.id;
    const request = requestTracker.begin();
    await args.runBusy(async () => {
      const result = await resolveCurrentProductRequest(
        requestTracker,
        request,
        () => mapUsdaFood(productId, candidate.fdcId),
      );
      if (!result.current) return;
      dispatch({ type: "map_food", detail: result.value, expectedProductId: productId });
      args.setMessage(`USDA mapping saved · ${candidate.description}`);
    });
  }

  function invalidateProductRequests() {
    retries.current.clear();
    requestTracker.invalidate();
  }

  return {
    productDetail: state.detail,
    productReturnScreen: state.returnTo,
    usdaQuery: state.usdaQuery,
    usdaCandidates: state.usdaCandidates,
    setUsdaQuery: (query: string) => {
      usdaQueryRef.current = query;
      dispatch({ type: "set_query", query });
    },
    setProductDetail: (detail: ProductDetail | null) => {
      invalidateProductRequests();
      dispatch(detail ? { type: "replace_detail", detail } : { type: "clear_detail" });
    },
    clearProductDetail: () => {
      invalidateProductRequests();
      dispatch({ type: "clear_detail" });
    },
    invalidateProductRequests,
    openProductDetail,
    refreshProductPrices,
    refreshProductWebFacts,
    saveManualProductFact,
    searchGenericFood,
    selectGenericFood,
  };
}
