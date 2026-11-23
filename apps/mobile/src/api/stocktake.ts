import type { StocktakeItem, StocktakeSession } from "@groceries/domain";
import { requestJson } from "./request";
import type { PantryItem } from "./types";

export async function fetchOpenStocktake(): Promise<StocktakeSession | null> {
  return (await requestJson<{ stocktake: StocktakeSession | null }>("/stocktakes/open")).stocktake;
}

export async function createStocktake(args: {
  sessionId: string;
  locationScope?: string;
}): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>("/stocktakes", {
    method: "POST",
    body: JSON.stringify({
      sessionId: args.sessionId,
      ...(args.locationScope ? { locationScope: args.locationScope } : {}),
    }),
  });
  return result.stocktake;
}

export async function updateStocktakeItem(args: {
  sessionId: string;
  itemId: string;
  action: "count" | "skip";
  countedRemaining?: number;
  expectedState: StocktakeItem["state"];
  expectedCountedRemaining?: number;
  operationId: string;
  eventAt?: string;
}): Promise<StocktakeSession> {
  const body = args.action === "count"
    ? { action: "count" as const, countedRemaining: args.countedRemaining }
    : { action: "skip" as const };
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(args.sessionId)}/items/${encodeURIComponent(args.itemId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        ...body,
        expectedState: args.expectedState,
        ...(args.expectedState === "counted" ? { expectedCountedRemaining: args.expectedCountedRemaining } : {}),
        operationId: args.operationId,
        ...(args.eventAt ? { eventAt: args.eventAt } : {}),
      }),
    },
  );
  return result.stocktake;
}

export async function cancelStocktake(sessionId: string): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(sessionId)}/cancel`,
    { method: "POST" },
  );
  return result.stocktake;
}

export async function applyStocktake(args: {
  sessionId: string;
  operationId: string;
  eventAt?: string;
}): Promise<{
  stocktake: StocktakeSession;
  pantry: PantryItem[];
  result: {
    sessionId: string;
    corrections: Array<{
      movementId: string;
      lotId: string;
      previousRemaining: number;
      remaining: number;
      unit: StocktakeItem["unit"];
    }>;
  };
}> {
  return requestJson(`/stocktakes/${encodeURIComponent(args.sessionId)}/apply`, {
    method: "POST",
    body: JSON.stringify({
      operationId: args.operationId,
      ...(args.eventAt ? { eventAt: args.eventAt } : {}),
    }),
  });
}
