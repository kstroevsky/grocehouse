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

export async function fetchPreparedDishes(): Promise<PreparedDishSummary[]> {
  const response = await requestJson<{ preparations: PreparedDishSummary[] }>("/preparations");
  return response.preparations;
}
