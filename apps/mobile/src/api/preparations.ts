import { requestJson } from "./request";
import type { PantryItem } from "./types";

export interface PreparedDishSummary {
  preparationId: string;
  recipeId: string;
  recipeVersion: number;
  recipeName: string;
  servings: number;
  status: "exact" | "estimated" | "incomplete";
  outputProductId: string;
  outputProductName: string;
  outputLotId: string;
  outputQuantity: number;
  unit: PantryItem["unit"];
  remaining: number;
  eaten: number;
  location?: string;
  preparedAt: string;
  preparedByMemberId: string;
  active: boolean;
  explicitlyClosed: boolean;
}

export interface PreparedDishDetail extends PreparedDishSummary {
  formerMembers?: Array<{ memberId: string; displayName: string }>;
  meals: Array<{
    mealId: string;
    quantity: number;
    unit: PantryItem["unit"];
    eatenAt: string;
    memberId: string;
    recordedByMemberId: string;
    reversed: boolean;
  }>;
  closures: Array<{
    closureId: string;
    discardedQuantity: number;
    unit: PantryItem["unit"];
    closedAt: string;
    closedByMemberId: string;
    reversed: boolean;
  }>;
}

export interface PreparedDishEatRequest {
  operationId: string;
  expectedRemaining: number;
  quantity: number;
  unit: PantryItem["unit"];
  memberId?: string;
  eventAt?: string;
}

export interface PreparedDishCloseRequest {
  operationId: string;
  expectedRemaining: number;
  eventAt?: string;
}

export interface PreparedDishFreezeRequest {
  operationId: string;
  expectedRemaining: number;
  eventAt?: string;
}

export interface PreparedDishEatResult {
  mealId: string;
  preparationId: string;
  movementId: string;
  lotId: string;
  quantity: number;
  unit: PantryItem["unit"];
  remaining: number;
  eatenAt: string;
  memberId: string;
  recordedByMemberId: string;
}

export interface PreparedDishCloseResult {
  closureId: string;
  preparationId: string;
  movementId: string;
  lotId: string;
  discardedQuantity: number;
  unit: PantryItem["unit"];
  remaining: 0;
  closedAt: string;
  closedByMemberId: string;
}

export interface PreparedDishFreezeResult {
  preparationId: string;
  lotId: string;
  remaining: number;
  unit: PantryItem["unit"];
  location: "freezer";
  frozenAt: string;
  frozenByMemberId: string;
}

export async function fetchPreparedDishes(state?: "active"): Promise<PreparedDishSummary[]> {
  const response = await requestJson<{ preparations: PreparedDishSummary[] }>(
    state ? `/preparations?state=${state}` : "/preparations",
  );
  return response.preparations;
}

export interface PreparedDishPage {
  preparations: PreparedDishSummary[];
  nextCursor: string | null;
}

export function fetchCompletedPreparedDishPage(limit: number, cursor?: string, search?: string): Promise<PreparedDishPage> {
  const query = `state=completed&limit=${limit}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}${search ? `&q=${encodeURIComponent(search)}` : ""}`;
  return requestJson<PreparedDishPage>(`/preparations?${query}`);
}

export async function fetchPreparedDish(preparationId: string): Promise<PreparedDishDetail> {
  const response = await requestJson<{ preparation: PreparedDishDetail }>(
    `/preparations/${encodeURIComponent(preparationId)}`,
  );
  return response.preparation;
}

export function eatPreparedDish(
  preparationId: string,
  request: PreparedDishEatRequest,
): Promise<{ result: PreparedDishEatResult; pantry: PantryItem[] }> {
  return requestJson(`/preparations/${encodeURIComponent(preparationId)}/eat`, {
    method: "POST",
    body: JSON.stringify(request),
  });
}

export function closePreparedDish(
  preparationId: string,
  request: PreparedDishCloseRequest,
): Promise<{ result: PreparedDishCloseResult; pantry: PantryItem[] }> {
  return requestJson(`/preparations/${encodeURIComponent(preparationId)}/close`, {
    method: "POST",
    body: JSON.stringify(request),
  });
}

export function freezePreparedDish(
  preparationId: string,
  request: PreparedDishFreezeRequest,
): Promise<{ result: PreparedDishFreezeResult; pantry: PantryItem[] }> {
  return requestJson(`/preparations/${encodeURIComponent(preparationId)}/freeze`, {
    method: "POST",
    body: JSON.stringify(request),
  });
}
