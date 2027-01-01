import { receiptOriginalDigest } from "@groceries/contracts";
import type { ReceiptPriceCheckCommand, ReviewedReceiptRole, CreateManualReceiptDraftRequest, ReceiptLineQuantityCommand, ReceiptReviewControlPressAction } from "@groceries/contracts";
import { mobileRequestHeaders } from "../household/requestIdentity";
import { API_BASE, requestJson, requestMobileResponseJson } from "./request";
import type { ConfirmDraftResult, ExternalProductCandidate, ProductDetail, RecoveryPhoto, ReviewDraft } from "./types";

export interface ReceiptIntakeStatus {
  originalSha256?: string;
  nativeFingerprint?: string;
  intakeId: string;
  state: "pending" | "processing" | "failed" | "completed";
  draftId?: string;
  source?: { originalName: string; sha256: string; sizeBytes?: number; contentType?: string };
}

export class ReceiptIntakePendingError extends Error {
  constructor(public readonly intake: ReceiptIntakeStatus) {
    super(`Receipt intake ${intake.intakeId} is ${intake.state}`);
    this.name = "ReceiptIntakePendingError";
  }
}

type ReceiptDraftResponse = {
  draft?: ReviewDraft;
  intake?: ReceiptIntakeStatus;
};

function reviewDraftFromResponse(result: ReceiptDraftResponse): ReviewDraft {
  if (result.draft) return result.draft;
  if (
    result.intake
    && typeof result.intake.intakeId === "string"
    && ["pending", "processing", "failed"].includes(result.intake.state)
  ) {
    throw new ReceiptIntakePendingError(result.intake);
  }
  throw new Error("Receipt intake response did not include a review draft or queued intake");
}

function appendOriginal(form: FormData, uri: string) {
  const digest = receiptOriginalDigest(uri);
  if (!digest) return {};
  form.append("original", { uri: uri + ".heic", name: "original.heic", type: "image/heic" } as unknown as Blob);
  return { headers: { "x-receipt-original-sha256": digest } };
}

export async function createImageDraft(args: {
  intakeId: string;
  uri: string;
  originalName: string;
  contentType?: "image/jpeg" | "image/png";
}): Promise<ReviewDraft> {
  const form = new FormData();
  const original = appendOriginal(form, args.uri);
  const lowerName = args.originalName.toLowerCase();
  const type = args.contentType ?? (lowerName.endsWith(".png") ? "image/png" : "image/jpeg");
  form.append("file", { uri: args.uri, name: args.originalName, type } as unknown as Blob);
  const result = await requestMobileResponseJson<ReceiptDraftResponse>(
    `${API_BASE}/receipt-drafts/from-image?intakeId=${encodeURIComponent(args.intakeId)}`,
    { method: "POST", ...original, body: form },
  );
  return reviewDraftFromResponse(result);
}

export async function createNativeImageDraft(args: {
  uri: string;
  originalName: string;
  submission: import('@groceries/contracts').AndroidReceiptObservationSubmission;
}): Promise<ReviewDraft> {
  const form = new FormData();
  form.append('metadata', JSON.stringify(args.submission));
  const original = appendOriginal(form, args.uri);
  const type = args.submission.imageContentType;
  form.append('file', { uri: args.uri, name: args.originalName, type } as unknown as Blob);
  const result = await requestMobileResponseJson<ReceiptDraftResponse>(
    `${API_BASE}/receipt-drafts/from-observations`, { method: 'POST', ...original, body: form },
  );
  return reviewDraftFromResponse(result);
}

export async function createManualReceiptDraft(args: CreateManualReceiptDraftRequest): Promise<ReviewDraft> {
  const result = await requestJson<ReceiptDraftResponse>("/receipt-drafts/manual", {
    method: "POST",
    body: JSON.stringify(args),
  });
  return reviewDraftFromResponse(result);
}

export async function fetchReceiptIntakeStatus(intakeId: string): Promise<ReceiptIntakeStatus> {
  const result = await requestJson<{ intake: ReceiptIntakeStatus }>(`/receipt-intakes/${encodeURIComponent(intakeId)}`);
  return result.intake;
}

export async function recoverFailedReceiptIntake(intakeId: string, args: CreateManualReceiptDraftRequest): Promise<ReviewDraft> {
  const result = await requestJson<ReceiptDraftResponse>(`/receipt-intakes/${encodeURIComponent(intakeId)}/manual-recovery`, {
    method: "POST",
    body: JSON.stringify(args),
  });
  return reviewDraftFromResponse(result);
}

export async function retryReceiptIntake(intakeId: string): Promise<ReviewDraft> {
  const result = await requestJson<ReceiptDraftResponse>(
    `/receipt-intakes/${encodeURIComponent(intakeId)}/retry`,
    { method: "POST" },
  );
  return reviewDraftFromResponse(result);
}

export async function uploadRecoveryPhoto(args: {
  draftId: string;
  photoId: string;
  uri: string;
  originalName: string;
  contentType?: "image/jpeg" | "image/png";
}): Promise<RecoveryPhoto> {
  const form = new FormData();
  const lowerName = args.originalName.toLowerCase();
  const type = args.contentType ?? (lowerName.endsWith(".png") ? "image/png" : "image/jpeg");
  form.append("file", { uri: args.uri, name: args.originalName, type } as unknown as Blob);
  const result = await requestMobileResponseJson<{ recoveryPhoto?: RecoveryPhoto }>(
    `${API_BASE}/receipt-drafts/${encodeURIComponent(args.draftId)}/recovery-photos?photoId=${encodeURIComponent(args.photoId)}`,
    { method: "POST", body: form },
  );
  if (!result.recoveryPhoto) throw new Error("Recovery photo upload completed without retained evidence");
  return result.recoveryPhoto;
}

export async function fetchRecoveryPhotos(draftId: string, signal?: AbortSignal): Promise<RecoveryPhoto[]> {
  const result = await requestJson<{ recoveryPhotos: RecoveryPhoto[] }>(
    `/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos`,
    { signal },
  );
  return result.recoveryPhotos;
}

export async function retryRecoveryPhotoDetection(draftId: string, photoId: string): Promise<RecoveryPhoto> {
  const result = await requestJson<{ recoveryPhoto: RecoveryPhoto }>(
    `/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos/${encodeURIComponent(photoId)}/detection`,
    { method: "POST" },
  );
  return result.recoveryPhoto;
}

export async function recordReceiptRetryAction(args:
  | { action: "queued_changes"; operationId: string; eventAt?: string }
  | { action: "recovery_photo_detection"; draftId: string; photoId: string; operationId: string; eventAt?: string }
): Promise<{ recorded: true; action: "queued_changes" | "recovery_photo_detection" }> {
  return requestJson("/receipt-effort/retry-actions", {
    method: "POST",
    body: JSON.stringify(args),
  });
}

export async function recordReceiptReviewControlPress(args: {
  draftId: string;
  action: ReceiptReviewControlPressAction;
  operationId: string;
  eventAt?: string;
}): Promise<{ recorded: true; action: ReceiptReviewControlPressAction; receiptDraftId: string }> {
  return requestJson("/receipt-effort/review-control-presses", {
    method: "POST",
    body: JSON.stringify(args),
  });
}

export function recoveryPhotoMediaSource(draftId: string, photoId: string): {
  uri: string;
  headers: Record<string, string>;
} {
  return {
    uri: `${API_BASE}/receipt-drafts/${encodeURIComponent(draftId)}/recovery-photos/${encodeURIComponent(photoId)}/media`,
    headers: mobileRequestHeaders(),
  };
}

export async function assignRecoveryCandidate(args: {
  draftId: string;
  photoId: string;
  candidateId: string;
  assignmentId: string;
  lineId: string;
  productId: string;
  operationId?: string;
  reviewRevision?: number;
  productMatchRevision?: number;
  eventAt?: string;
}): Promise<{ draft: ReviewDraft; recoveryPhotos: RecoveryPhoto[] }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(args.draftId)}/recovery-photos/${encodeURIComponent(args.photoId)}/candidates/${encodeURIComponent(args.candidateId)}/assignment`,
    {
      method: "PATCH",
      body: JSON.stringify({
        action: "assign",
        assignmentId: args.assignmentId,
        lineId: args.lineId,
        productId: args.productId,
        operationId: args.operationId,
        reviewRevision: args.reviewRevision,
        productMatchRevision: args.productMatchRevision,
        eventAt: args.eventAt,
      }),
    },
  );
}

export async function rejectRecoveryCandidate(args: {
  draftId: string;
  photoId: string;
  candidateId: string;
  operationId?: string;
  reviewRevision?: number;
  productMatchRevision?: number;
  eventAt?: string;
}): Promise<{ draft: ReviewDraft; recoveryPhotos: RecoveryPhoto[] }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(args.draftId)}/recovery-photos/${encodeURIComponent(args.photoId)}/candidates/${encodeURIComponent(args.candidateId)}/assignment`,
    {
      method: "PATCH",
      body: JSON.stringify({
        action: "reject",
        operationId: args.operationId,
        reviewRevision: args.reviewRevision,
        productMatchRevision: args.productMatchRevision,
        eventAt: args.eventAt,
      }),
    },
  );
}

export async function createFixtureDraft(args: {
  intakeId: string;
  fixtureId: "edeka" | "kaufland";
  originalName: string;
}): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>("/receipt-drafts/from-fixture", {
    method: "POST",
    body: JSON.stringify(args),
  });
  return result.draft;
}

export async function fetchDraft(draftId: string): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(`/receipt-drafts/${encodeURIComponent(draftId)}`);
  return result.draft;
}

export async function resolveDuplicateReview(
  draft: Pick<ReviewDraft, "id" | "reviewRevision">,
  action: "same_purchase" | "distinct_purchase",
  operationId?: string,
  eventAt?: string,
): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draft.id)}/duplicate-review`,
    {
      method: "PATCH",
      body: JSON.stringify({
        action,
        ...(operationId ? { operationId, reviewRevision: draft.reviewRevision, ...(eventAt ? { eventAt } : {}) } : {}),
      }),
    },
  );
  return result.draft;
}

export async function verifyReceiptPrices(command: ReceiptPriceCheckCommand & { operationId: string; eventAt: string }) {
  const { draftId, ...body } = command;
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draftId)}/verified-prices`,
    { method: "PATCH", body: JSON.stringify(body) },
  );
  return result.draft;
}

export async function updateDraftLineAmount(
  draft: Pick<ReviewDraft, "id" | "reviewRevision">,
  lineId: string,
  paidMinor: number,
  operationId?: string,
  eventAt?: string,
  textEntryCharacters?: number,
  reviewedRole?: ReviewedReceiptRole,
): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(lineId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({
        paidMinor,
        ...(reviewedRole ? { reviewedRole } : {}),
        ...(textEntryCharacters !== undefined ? { textEntryCharacters } : {}),
        ...(operationId ? { operationId, reviewRevision: draft.reviewRevision, ...(eventAt ? { eventAt } : {}) } : {}),
      }),
    },
  );
  return result.draft;
}

export async function updateDraftLineQuantity(command: ReceiptLineQuantityCommand & { operationId: string; eventAt: string }): Promise<ReviewDraft> {
  const { draftId, lineId, ...body } = command;
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(lineId)}/quantity`,
    { method: "PATCH", body: JSON.stringify(body) },
  );
  return result.draft;
}

export async function updateDraftPrintedTotal(
  draft: Pick<ReviewDraft, "id" | "reviewRevision">,
  printedTotalMinor: number,
  operationId?: string,
  eventAt?: string,
  textEntryCharacters?: number,
): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draft.id)}/printed-total`,
    {
      method: "PATCH",
      body: JSON.stringify({
        printedTotalMinor,
        ...(textEntryCharacters !== undefined ? { textEntryCharacters } : {}),
        ...(operationId ? { operationId, reviewRevision: draft.reviewRevision, ...(eventAt ? { eventAt } : {}) } : {}),
      }),
    },
  );
  return result.draft;
}

export async function updateDraftPurchaseDate(
  draft: Pick<ReviewDraft, "id" | "reviewRevision">,
  purchasedAt: string,
  operationId: string,
  eventAt: string,
): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draft.id)}/purchased-at`,
    {
      method: "PATCH",
      body: JSON.stringify({ purchasedAt, reviewRevision: draft.reviewRevision, operationId, eventAt }),
    },
  );
  return result.draft;
}

export async function resolveDraftLineProduct(
  draft: Pick<ReviewDraft, "id" | "reviewRevision" | "productMatchRevision">,
  lineId: string,
  choice: { action: "create" | "create_generic" } | { action: "match"; productId: string } | { action: "reject" },
  operationId?: string,
  eventAt?: string,
): Promise<ReviewDraft> {
  const result = await requestJson<{ draft: ReviewDraft }>(
    `/receipt-drafts/${encodeURIComponent(draft.id)}/lines/${encodeURIComponent(lineId)}/product`,
    {
      method: "PATCH",
      body: JSON.stringify({
        ...choice,
        ...(operationId ? {
          operationId,
          reviewRevision: draft.reviewRevision,
          productMatchRevision: draft.productMatchRevision,
          ...(eventAt ? { eventAt } : {}),
        } : {}),
      }),
    },
  );
  return result.draft;
}

export async function lookupDraftLineBarcode(
  draftId: string,
  lineId: string,
  barcode: string,
  barcodeType?: "upc_e",
  guard?: { operationId: string; eventAt: string; reviewRevision: number; productMatchRevision: number },
): Promise<{ draft: ReviewDraft; product?: ProductDetail; cacheHit: boolean }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(lineId)}/products/barcode`,
    {
      method: "POST",
      body: JSON.stringify({ barcode, ...(barcodeType ? { barcodeType } : {}), ...(guard ?? {}) }),
    },
  );
}

export async function searchDraftLineProducts(
  draftId: string,
  lineId: string,
  query: string,
): Promise<{ products: ExternalProductCandidate[]; cacheHit: boolean }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(lineId)}/products/search`,
    { method: "POST", body: JSON.stringify({ query }) },
  );
}

export async function chooseDraftLineSearchProduct(
  draftId: string,
  lineId: string,
  barcode: string,
  guard?: { operationId: string; eventAt: string; reviewRevision: number; productMatchRevision: number },
): Promise<{ draft: ReviewDraft; product?: ProductDetail; cacheHit: boolean }> {
  return requestJson(
    `/receipt-drafts/${encodeURIComponent(draftId)}/lines/${encodeURIComponent(lineId)}/products/search/choose`,
    { method: "POST", body: JSON.stringify({ barcode, ...(guard ?? {}) }) },
  );
}

export async function confirmDraft(
  draft: Pick<ReviewDraft, "id" | "reviewRevision" | "productMatchRevision">,
  operationId: string,
  lineIds?: string[],
  eventAt?: string,
): Promise<ConfirmDraftResult> {
  return requestJson<ConfirmDraftResult>(`/receipt-drafts/${encodeURIComponent(draft.id)}/confirm`, {
    method: "POST",
    body: JSON.stringify({
      operationId,
      reviewRevision: draft.reviewRevision,
      productMatchRevision: draft.productMatchRevision,
      ...(lineIds ? { lineIds } : {}),
      ...(eventAt ? { eventAt } : {}),
    }),
  });
}
