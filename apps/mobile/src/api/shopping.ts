import type {
  DeleteMinimumStockRuleRequest,
  MinimumStockRuleRequest,
  RefreshMinimumStockRequest,
} from "@groceries/contracts";
import { requestJson } from "./request";
import type { MinimumStockRefreshResult, MinimumStockRule } from "./types";

export async function fetchMinimumStockRules(): Promise<MinimumStockRule[]> {
  return (await requestJson<{ rules: MinimumStockRule[] }>("/shopping/minimum-stock-rules")).rules;
}

export async function saveMinimumStockRule(
  productId: string,
  request: MinimumStockRuleRequest,
): Promise<MinimumStockRule> {
  const response = await requestJson<{ result: { rule: MinimumStockRule } }>(
    `/products/${encodeURIComponent(productId)}/minimum-stock`,
    { method: "PUT", body: JSON.stringify(request) },
  );
  return response.result.rule;
}

export async function removeMinimumStockRule(
  productId: string,
  request: DeleteMinimumStockRuleRequest,
): Promise<void> {
  await requestJson(
    `/products/${encodeURIComponent(productId)}/minimum-stock`,
    { method: "DELETE", body: JSON.stringify(request) },
  );
}

export async function refreshMinimumStockSuggestions(
  request: RefreshMinimumStockRequest,
): Promise<MinimumStockRefreshResult> {
  const response = await requestJson<{ result: MinimumStockRefreshResult }>(
    "/shopping/minimum-stock/refresh",
    { method: "POST", body: JSON.stringify(request) },
  );
  return response.result;
}
