import type {
  AddRecipeShoppingRequest,
  CreateShoppingIntentRequest,
  CreateDepletionShoppingIntentRequest,
  DeleteMinimumStockRuleRequest,
  MinimumStockRuleRequest,
  RefreshMinimumStockRequest,
  ResolveShoppingIntentRequest,
  UpdateShoppingIntentRequest,
} from "@groceries/contracts";
import { requestJson } from "./request";
import type {
  MinimumStockRefreshResult,
  MinimumStockRule,
  RecurringShoppingSuggestion,
  ShoppingIntent,
} from "./types";

export async function fetchShoppingIntents(includeResolved = false): Promise<ShoppingIntent[]> {
  return (await requestJson<{ intents: ShoppingIntent[] }>(
    includeResolved ? "/shopping/intents?includeResolved=true" : "/shopping/intents",
  )).intents;
}

export async function createShoppingIntent(request: CreateShoppingIntentRequest): Promise<ShoppingIntent[]> {
  const response = await requestJson<{ result: { intents: ShoppingIntent[] } }>(
    "/shopping/intents",
    { method: "POST", body: JSON.stringify(request) },
  );
  return response.result.intents;
}

export async function updateShoppingIntent(
  intentId: string,
  request: UpdateShoppingIntentRequest,
): Promise<ShoppingIntent> {
  const response = await requestJson<{ result: { intent: ShoppingIntent } }>(
    `/shopping/intents/${encodeURIComponent(intentId)}`,
    { method: "PATCH", body: JSON.stringify(request) },
  );
  return response.result.intent;
}

export async function createRecipeShoppingIntents(
  recipeId: string,
  version: number,
  request: AddRecipeShoppingRequest,
): Promise<ShoppingIntent[]> {
  const response = await requestJson<{ result: { intents: ShoppingIntent[] } }>(
    `/recipes/${encodeURIComponent(recipeId)}/versions/${version}/shopping-intents`,
    { method: "POST", body: JSON.stringify(request) },
  );
  return response.result.intents;
}

export async function createDepletionShoppingIntent(
  movementId: string,
  request: CreateDepletionShoppingIntentRequest,
): Promise<ShoppingIntent[]> {
  const response = await requestJson<{ result: { intents: ShoppingIntent[] } }>(
    `/movements/${encodeURIComponent(movementId)}/shopping-intent`,
    { method: "POST", body: JSON.stringify(request) },
  );
  return response.result.intents;
}

export async function resolveShoppingIntent(
  intentId: string,
  request: ResolveShoppingIntentRequest,
): Promise<ShoppingIntent> {
  const response = await requestJson<{ result: { intent: ShoppingIntent } }>(
    `/shopping/intents/${encodeURIComponent(intentId)}/resolve`,
    { method: "POST", body: JSON.stringify(request) },
  );
  return response.result.intent;
}

export async function fetchRecurringShoppingSuggestions(): Promise<RecurringShoppingSuggestion[]> {
  return (await requestJson<{ suggestions: RecurringShoppingSuggestion[] }>("/shopping/recurring-suggestions")).suggestions;
}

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
