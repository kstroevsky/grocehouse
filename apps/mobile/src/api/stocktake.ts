import type { StocktakeItem, StocktakeObservationViewType, StocktakeSession } from "@groceries/domain";
import type { AddStocktakeFoundItemRequest, LinkStocktakeFoundItemRequest, RelocateStocktakeFoundItemRequest, RenameStocktakeFoundItemRequest, StocktakePhotoAnalysis, UpdateStocktakeFoundItemRequest } from "@groceries/contracts";
import { mobileRequestHeaders } from "../household/requestIdentity";
import { API_BASE, requestJson, requestMobileResponseJson } from "./request";
import type { PantryItem } from "./types";

const STOCKTAKE_PHOTO_ANALYSIS_REQUEST_TIMEOUT_MS = 330_000;

export async function fetchOpenStocktake(): Promise<StocktakeSession | null> {
  return (await requestJson<{ stocktake: StocktakeSession | null }>("/stocktakes/open")).stocktake;
}

export function stocktakeObservationMediaSource(sessionId: string, observationId: string): {
  uri: string;
  headers: Record<string, string>;
} {
  return {
    uri: `${API_BASE}/stocktakes/${encodeURIComponent(sessionId)}/observations/${encodeURIComponent(observationId)}/media`,
    headers: mobileRequestHeaders(),
  };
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

export async function uploadStocktakeObservation(args: {
  sessionId: string;
  observationId: string;
  viewType: StocktakeObservationViewType;
  uri: string;
  originalName: string;
  contentType?: "image/jpeg" | "image/png";
  capturedAt?: string;
}): Promise<StocktakeSession> {
  const form = new FormData();
  const lowerName = args.originalName.toLowerCase();
  const type = args.contentType ?? (lowerName.endsWith(".png") ? "image/png" : "image/jpeg");
  form.append("file", { uri: args.uri, name: args.originalName, type } as unknown as Blob);
  const query = [
    `observationId=${encodeURIComponent(args.observationId)}`,
    `viewType=${encodeURIComponent(args.viewType)}`,
    ...(args.capturedAt ? [`capturedAt=${encodeURIComponent(args.capturedAt)}`] : []),
  ].join("&");
  const result = await requestMobileResponseJson<{ stocktake: StocktakeSession }>(
    `${API_BASE}/stocktakes/${encodeURIComponent(args.sessionId)}/observations?${query}`,
    { method: "POST", body: form },
  );
  return result.stocktake;
}

export async function analyzeStocktakePhotos(sessionId: string): Promise<StocktakePhotoAnalysis> {
  const result = await requestMobileResponseJson<{ analysis: StocktakePhotoAnalysis }>(
    `${API_BASE}/stocktakes/${encodeURIComponent(sessionId)}/analyze-photos`,
    { method: "POST" },
    STOCKTAKE_PHOTO_ANALYSIS_REQUEST_TIMEOUT_MS,
  );
  return result.analysis;
}

export async function addStocktakeFoundItem(
  sessionId: string,
  item: AddStocktakeFoundItemRequest,
): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(sessionId)}/found-items`,
    { method: "POST", body: JSON.stringify(item) },
  );
  return result.stocktake;
}

export async function removeStocktakeFoundItem(
  sessionId: string,
  clientItemId: string,
): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(sessionId)}/found-items/${encodeURIComponent(clientItemId)}`,
    { method: "DELETE" },
  );
  return result.stocktake;
}

export async function updateStocktakeFoundItem(
  sessionId: string,
  clientItemId: string,
  request: UpdateStocktakeFoundItemRequest,
): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(sessionId)}/found-items/${encodeURIComponent(clientItemId)}`,
    { method: "PATCH", body: JSON.stringify(request) },
  );
  return result.stocktake;
}

export async function renameStocktakeFoundItem(
  sessionId: string,
  clientItemId: string,
  request: RenameStocktakeFoundItemRequest,
): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(sessionId)}/found-items/${encodeURIComponent(clientItemId)}/name`,
    { method: "PATCH", body: JSON.stringify(request) },
  );
  return result.stocktake;
}

export async function relocateStocktakeFoundItem(
  sessionId: string,
  clientItemId: string,
  request: RelocateStocktakeFoundItemRequest,
): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(sessionId)}/found-items/${encodeURIComponent(clientItemId)}/location`,
    { method: "PATCH", body: JSON.stringify(request) },
  );
  return result.stocktake;
}

export async function linkStocktakeFoundItem(
  sessionId: string,
  clientItemId: string,
  request: LinkStocktakeFoundItemRequest,
): Promise<StocktakeSession> {
  const result = await requestJson<{ stocktake: StocktakeSession }>(
    `/stocktakes/${encodeURIComponent(sessionId)}/found-items/${encodeURIComponent(clientItemId)}/product`,
    { method: "PATCH", body: JSON.stringify(request) },
  );
  return result.stocktake;
}

export async function resolveStocktakePhotoBarcode(args: {
  sessionId: string;
  analysis: StocktakePhotoAnalysis;
  requestId: string;
  proposalId: string;
  barcode: string;
  barcodeType?: "upc_e";
}): Promise<StocktakePhotoAnalysis> {
  const result = await requestJson<{ analysis: StocktakePhotoAnalysis }>(
    `/stocktakes/${encodeURIComponent(args.sessionId)}/resolve-photo-barcode`,
    {
      method: "POST",
      body: JSON.stringify({
        analysis: args.analysis,
        requestId: args.requestId,
        proposalId: args.proposalId,
        barcode: args.barcode,
        ...(args.barcodeType ? { barcodeType: args.barcodeType } : {}),
      }),
    },
  );
  return result.analysis;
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
