import type { ReceiptLineCandidate } from "@groceries/domain";
import { ReceiptIntakePendingError, type ReviewDraft, type ReceiptIntakeStatus } from "../../api";
import { receiptOriginalDigest, androidReceiptObservationSubmissionSchema, nativeReceiptCommandSchema, readAndroidItemPairs, readAndroidPaymentEvidence, readAndroidReceiptTotal, readAndroidSavings, readKilogramRows } from "@groceries/contracts";
import type { RecoveryCropRegion } from "./recoveryCrop";
import type { NativeReceiptOcrResult } from "../../../modules/receipt-ocr/src/ReceiptOcr.types";
import type {
  ManualReceiptEvidence,
  OutboxRecord,
  ReceiptDraftCreatePayload,
  ReceiptRecoveryPhotoUploadPayload,
  ReplayDispatchResult,
} from "../../offline/outbox";
import { canonicalPayloadJson } from "../../offline/outbox";
import type { ReceiptSessionRow, reconcileReceiptDraftSession } from "../../localDb";
import { MISSING_RECEIPT_SOURCE_URI, isManualReceiptSource, manualReceiptOperationId, manualReceiptRecoveryOperationId } from "../../localDb/receiptSessionSource";
import { createNativeReceiptSubmission, matchesNativeIntake, verifiedPurchaseDay } from "./createNativeReceiptSubmission";

// A marker is a prompt to check the original, never a currency assignment.
// Product names can contain codes ("BIO PLN") or OCR errors ("$PAR").
function nonEuroMarker(lines: readonly { text: string }[]) {
  for (const { text } of lines) {
    const value = text.trim();
    const header = /(?:^|\s)(?:VAT|TOTAL|PAGAR)\s+(R\$|£|\$)$/.exec(value);
    if (header) return header[1];
    const symbol = /(?:^|[\s:@/(-])([£$])\s*\d+[.,]\d{2}\b/.exec(value);
    if (symbol) return symbol[1];
    if (/^TOTAL CHF:?$/i.test(value)) return "CHF";
    const code = /\b(GBP|PLN|SEK|DKK|NOK|CHF|USD|CAD|AUD|CZK|RON|HUF|BGN)\b/.exec(value);
    if (!code) continue;
    const before = value.slice(0, code.index).trim();
    const after = value.slice(code.index + code[0].length).trim();
    if ((!before && !after) || (/\d[.,]\d{2}$/.test(before) && /^(?:\/kg)?$/i.test(after))
      || (/^(?:SUMA|TOTAL|BELOPP:)?$/i.test(before) && /^\d+[.,]\d{2}$/.test(after))) return code[0];
  }
}

function matchingNativeSubmission(session: ReceiptSessionRow, image: OutboxRecord, intake: ReceiptIntakeStatus) {
  if (image.kind !== "receipt_native_create" || !intake.nativeFingerprint
    || image.operation_id !== `receipt-draft:${session.id}`) return;
  let payload: unknown;
  try {
    payload = JSON.parse(image.payload_json);
  } catch {
    return;
  }
  const parsed = nativeReceiptCommandSchema.safeParse(payload);
  if (!parsed.success || parsed.data.sessionId !== session.id || parsed.data.uri !== session.source_uri
    || parsed.data.originalName !== session.source_name) return;
  const saved = parsed.data.nativeSubmission;
  return matchesNativeIntake(saved, intake) ? saved : undefined;
}

// Retain the user-entered calendar day, never the transport-only noon time.
// Suggested charges, quantities and roles stay out of the manual command.
function recoveryEvidence(session: ReceiptSessionRow, image: OutboxRecord, intake: ReceiptIntakeStatus): ManualRecoveryCheck {
  const saved = matchingNativeSubmission(session, image, intake);
  if (!saved) return { rows: [] };
  const region = (box: { left: number; top: number; right: number; bottom: number }) => ({
    page: 0, x: box.left / saved.imageWidth, y: box.top / saved.imageHeight,
    width: (box.right - box.left) / saved.imageWidth, height: (box.bottom - box.top) / saved.imageHeight,
  });
  const native = { ...saved, coordinateSystem: "mlkit-image-pixels" as const };
  const pairs = readAndroidItemPairs(native, "recovery");
  const marker = nonEuroMarker(saved.lines);
  const weights = pairs.length && !marker ? readKilogramRows(saved.lines) : [];
  const rows = pairs.map(({ name, price, unclearPrice, quantity, adjustment = quantity?.possibleReduction }, index) => {
    // Include a nearby calculation in the photo only. Never transfer OCR
    // grams, rates or units to the editable purchase.
    const weight = !quantity && !adjustment ? weights.find(w => w.currency === "EUR" && w.charge === price) : undefined;
    const box = weight?.line.bounds;
    const unit = weight?.unit?.bounds;
    const adjacent = box && box.left >= name.bounds.left && box.left < name.bounds.right
      && box.top >= name.bounds.top + (name.bounds.bottom - name.bounds.top) / 2
      && !saved.lines.some(l => {
        if (l === name || l === price || l === weight.line || l === weight.unit || !l.bounds) return false;
        const center = (l.bounds.top + l.bounds.bottom) / 2;
        return center > name.bounds.bottom && center < box.bottom;
      });
    return {
      sequence: index + 1, rawText: name.text, unclearPrice,
      sourceRegion: { ...region(name.bounds), price: region(price.bounds) },
      ...(adjacent && { weightRegion: region({ ...box, right: unit?.right ?? box.right,
        top: Math.min(box.top, unit?.top ?? box.top), bottom: Math.max(box.bottom, unit?.bottom ?? box.bottom) }) }),
      ...(quantity && { checkQuantity: true }),
      ...(adjustment && { discount: {
        sequence: index + 1, rawText: adjustment.name.text,
        sourceRegion: { ...region(adjustment.name.bounds), price: region(adjustment.price.bounds) },
      } }),
    };
  });
  const savings = readAndroidSavings(native);
  const check: ManualRecoveryCheck = { purchaseDay: saved.purchasedAt.slice(0, 10), rows };
  if (marker) check.nonEuroMarker = marker;
  const payment = readAndroidPaymentEvidence(native, "preview");
  if (payment) {
    check.payment = payment.map(({ name, price }, index) => ({
      sequence: index + 1, rawText: name.text,
      sourceRegion: { ...region(name.bounds), price: region(price.bounds) },
    }));
  } else if (rows.length && !readAndroidReceiptTotal(native, "preview")) check.missingTotal = true;
  if (savings) {
    const evidence = savings.kind === "basket"
      ? [savings.gross, ...savings.reductions, savings.paid]
      : [savings.gross, ...savings.reductions];
    check.savings = {
      kind: savings.kind,
      strips: evidence.map(({ name, price }, index) => ({
        sequence: index + 1, rawText: name.text,
        sourceRegion: { ...region(name.bounds), price: region(price.bounds) },
      })),
    };
  }
  return check;
}

type RecoveryStrip = Pick<ReceiptLineCandidate, "sequence" | "rawText" | "sourceRegion">;

export interface ManualRecoveryCheck {
  purchaseDay?: string;
  missingTotal?: boolean;
  payment?: RecoveryStrip[];
  nonEuroMarker?: string;
  savings?: { kind: "basket" | "stack"; strips: RecoveryStrip[] };
  rows: (RecoveryStrip & { unclearPrice: boolean; checkQuantity?: boolean; weightRegion?: RecoveryCropRegion; discount?: RecoveryStrip })[];
}

export interface ReceiptImageAsset {
  uri: string;
  fileName?: string | null;
}

export interface PendingRecoveryUpload {
  operationId: string;
  draftId: string;
  photoId: string;
  uri: string;
  originalName: string;
  state: "pending" | "failed";
}

export interface ReceiptSessionTransition {
  sessionId: string | null;
  draftId: string | null;
}

type ReceiptIntakeOperation =
  | {
      operationId: string;
      kind: "receipt_draft_create" | "receipt_native_create";
      payload: ReceiptDraftCreatePayload;
    }
  | {
      operationId: string;
      kind: "receipt_recovery_photo_upload";
      payload: ReceiptRecoveryPhotoUploadPayload;
    };

export interface ReceiptIntakeWorkflowRuntime {
  currentSession(): ReceiptSessionRow | null;
  currentDraft(): ReviewDraft | null;
  activeSessionId(): string | null;
  activeDraftId(): string | null;
  isIntakeCurrent(): boolean;
  beginSessionTransition(): ReceiptSessionTransition;
  restoreSessionTransition(previous: ReceiptSessionTransition): void;
  activateSession(session: ReceiptSessionRow): void;
  setActiveSession(session: ReceiptSessionRow): void;
  setActiveDraft(draft: ReviewDraft): void;
  fetchIntakeStatus(sessionId: string): Promise<ReceiptIntakeStatus>;
  receiptSourceAvailable(uri: string): boolean;
  matchesAcceptedReceiptSource(uri: string, source: ReceiptIntakeStatus["source"]): boolean;
  queueManualRecovery(sessionId: string, evidence: ManualReceiptEvidence, expectedSource: { uri: string; name: string }): Promise<ReceiptSessionRow>;
  fetchDraft(draftId: string): Promise<ReviewDraft>;
  clearConfirmedReceipt(): void;
  refreshRemote(): Promise<void>;
  createManualSession(evidence: ManualReceiptEvidence): Promise<ReceiptSessionRow>;
  createSession(source: { uri: string; name: string }): Promise<ReceiptSessionRow>;
  replaceSessionSource(sessionId: string, source: { uri: string; name: string }): Promise<ReceiptSessionRow>;
  normalizeReceiptImage: typeof import("./receiptSource").normalizeReceiptImageSource;
  recognizeReceiptImage?(uri: string): Promise<NativeReceiptOcrResult>;
  digestReceiptSource?(uri: string): { sha256: string; sizeBytes: number; contentType: "image/png" | "image/jpeg" };
  releaseNormalizedReceiptImage(uri: string): void;
  retainReceiptSource: typeof import("./receiptSource").retainReceiptSource;
  releaseReceiptSource(uri: string): void;
  retainRecoveryPhotoSource(
    source: { uri: string; originalName: string },
    photoId: string,
  ): { uri: string; originalName: string };
  releaseRecoveryPhotoSource(uri: string): void;
  nextClientId(prefix: "photo"): string;
  now(): number;
  enqueueOperation(operation: ReceiptIntakeOperation): Promise<OutboxRecord>;
  replaceQueuedReceiptDraftSource(
    operationId: string,
    payload: ReceiptDraftCreatePayload,
  ): Promise<OutboxRecord>;
  retryAcceptedReceiptIntake(sessionId: string): Promise<ReviewDraft | null>;
  reconcileReceiptDraft(
    sessionId: string,
    operationId: string,
    draft: ReviewDraft,
    expected: Parameters<typeof reconcileReceiptDraftSession>[2]["expected"],
  ): Promise<ReceiptSessionRow>;
  replayThroughOperation(operationId: string): Promise<ReplayDispatchResult | null>;
  outboxOperation(operationId: string): Promise<OutboxRecord | null>;
  refreshLocal(): Promise<void>;
  setRecoveryUpload(upload: PendingRecoveryUpload | null): void;
  setMessage(message: string): void;
  setScreen(screen: "intake" | "review"): void;
}

export function createReceiptIntakeWorkflow(runtime: ReceiptIntakeWorkflowRuntime) {
  const pairedNotice = "HEIC original and JPEG copy saved together for upload.";
  const conversionNotice = "Using a converted JPEG. Keep the original file separately.";
  async function normalizedReceiptSource(
    asset: ReceiptImageAsset,
    fallbackName: string,
    origin: "picker" | "retained" = "picker",
  ) {
    const normalized = await runtime.normalizeReceiptImage({
      uri: asset.uri,
      originalName: asset.fileName ?? fallbackName,
    }, origin === "retained" || Boolean(runtime.recognizeReceiptImage));
    try {
      const retained = runtime.retainReceiptSource({ uri: normalized.uri, name: normalized.originalName,
        ...(normalized.original ? { original: normalized.original } : {}) });
      return { retained, converted: normalized.uri !== asset.uri, paired: Boolean(normalized.original) };
    } finally {
      if (normalized.uri !== asset.uri) runtime.releaseNormalizedReceiptImage(normalized.uri);
    }
  }

  async function startReceiptSession(asset: ReceiptImageAsset, origin: "picker" | "retained" = "picker"): Promise<void> {
    const session = runtime.currentSession();
    if (session && isManualReceiptSource(session.source_uri)) {
      throw new Error("Finish the active manual purchase first.");
    }
    if (session?.pending_manual_recovery) throw new Error("Finish the queued manual recovery first.");
    const { retained, converted, paired } = await normalizedReceiptSource(asset, `receipt-${runtime.now()}.jpg`, origin);
    const previous = runtime.beginSessionTransition();
    let next: ReceiptSessionRow;
    try {
      next = await runtime.createSession(retained);
    } catch (reason) {
      runtime.releaseReceiptSource(retained.uri);
      runtime.restoreSessionTransition(previous);
      throw reason;
    }
    runtime.activateSession(next);
    await runtime.refreshLocal();
    if (converted && runtime.activeSessionId() === next.id) runtime.setMessage(paired ? pairedNotice : conversionNotice);
  }

  async function recoverMissingDraft(session: ReceiptSessionRow): Promise<void> {
    if (isManualReceiptSource(session.source_uri)) {
      throw new Error("This manual receipt review is unavailable on the server. The local session is preserved, but automatic recovery requires a receipt image.");
    }
    if (session.pending_manual_recovery) {
      throw new Error("Resolve the queued manual receipt recovery before restarting this receipt.");
    }

    const paired = receiptOriginalDigest(session.source_uri);
    if (runtime.receiptSourceAvailable(session.source_uri)
      && (!paired || runtime.receiptSourceAvailable(session.source_uri + ".heic"))) {
      // This image has already passed through intake. Avoid a second lossy conversion.
      await startReceiptSession({ uri: session.source_uri, fileName: session.source_name }, "retained");
      runtime.setMessage("The server no longer has this receipt review. A new session is ready from the saved image. Analyze it again and re-enter any corrections.");
      return;
    }

    // Reusing the old path would let replacement cleanup delete a surviving file.
    const previous = runtime.beginSessionTransition();
    let next: ReceiptSessionRow;
    try {
      next = await runtime.createSession({ uri: MISSING_RECEIPT_SOURCE_URI, name: session.source_name });
    } catch (reason) {
      runtime.restoreSessionTransition(previous);
      throw reason;
    }
    runtime.activateSession(next);
    await runtime.refreshLocal();
    runtime.setMessage(paired
      ? "The server review is unavailable and the saved receipt pair is incomplete. Restore the original image to start again. The older session keeps its remaining files."
      : "The server review and local receipt image are unavailable. Restore the original image, then analyze it again. The older session record is preserved.");
  }

  async function restoreReceiptSource(asset: ReceiptImageAsset): Promise<void> {
    const session = runtime.currentSession();
    if (!session || isManualReceiptSource(session.source_uri)) return;
    if (session?.pending_manual_recovery) throw new Error("Finish the queued manual recovery first.");
    const { retained, converted, paired } = await normalizedReceiptSource(asset, `receipt-${runtime.now()}.jpg`);
    let next: ReceiptSessionRow;
    try {
      next = await runtime.replaceSessionSource(session.id, retained);
    } catch (reason) {
      runtime.releaseReceiptSource(retained.uri);
      throw reason;
    }
    if (runtime.activeSessionId() === session.id) runtime.setActiveSession(next);
    if (session.source_uri !== MISSING_RECEIPT_SOURCE_URI) runtime.releaseReceiptSource(session.source_uri);
    await runtime.refreshLocal();
    if (runtime.activeSessionId() === next.id) {
      runtime.setMessage(paired ? pairedNotice : converted ? `Receipt image restored. ${conversionNotice}` : "Receipt image restored");
    }
  }

  async function recoveryUploadForAsset(asset: ReceiptImageAsset, draftId: string): Promise<PendingRecoveryUpload> {
    const photoId = runtime.nextClientId("photo");
    const originalName = asset.fileName ?? `packages-${runtime.now()}.jpg`;
    const normalized = await runtime.normalizeReceiptImage({ uri: asset.uri, originalName });
    let retained: { uri: string; originalName: string };
    try {
      retained = runtime.retainRecoveryPhotoSource(normalized, photoId);
    } finally {
      runtime.releaseNormalizedReceiptImage(normalized.uri);
    }
    return {
      operationId: `recovery-photo-${photoId}`,
      draftId,
      photoId,
      uri: retained.uri,
      originalName: retained.originalName,
      state: "pending",
    };
  }

  async function replayRecoveryUpload(upload: PendingRecoveryUpload): Promise<void> {
    const dispatched = await runtime.replayThroughOperation(upload.operationId);
    await runtime.refreshLocal();
    if (dispatched?.kind === "receipt_recovery_photo_upload") {
      if (runtime.activeDraftId() === upload.draftId) {
        runtime.setMessage("Grouped package photo retained for recovery review");
      }
      return;
    }
    if (runtime.activeDraftId() !== upload.draftId) return;
    const remaining = await runtime.outboxOperation(upload.operationId);
    runtime.setMessage(
      remaining?.state === "failed"
        ? "Recovery photo upload needs review"
        : "Recovery photo retained locally and queued for retry",
    );
  }

  async function enqueueRecoveryUpload(asset: ReceiptImageAsset): Promise<void> {
    const draft = runtime.currentDraft();
    if (!draft) return;
    const upload = await recoveryUploadForAsset(asset, draft.id);
    try {
      await runtime.enqueueOperation({
        operationId: upload.operationId,
        kind: "receipt_recovery_photo_upload",
        payload: {
          draftId: upload.draftId,
          photoId: upload.photoId,
          uri: upload.uri,
          originalName: upload.originalName,
        },
      });
    } catch (reason) {
      runtime.releaseRecoveryPhotoSource(upload.uri);
      throw reason;
    }
    if (runtime.activeDraftId() === upload.draftId) runtime.setRecoveryUpload(upload);
    await runtime.refreshLocal();
    await replayRecoveryUpload(upload);
  }

  async function submitRecoveryUpload(upload: PendingRecoveryUpload): Promise<void> {
    if (upload.state === "failed") {
      runtime.setMessage("This retained upload was rejected. Discard the failed change before choosing the photo again.");
      return;
    }
    await replayRecoveryUpload(upload);
  }

  async function replayManualPurchase(session: ReceiptSessionRow | null): Promise<void> {
    if (!session || session.status !== "selected") return;
    const manual = isManualReceiptSource(session.source_uri);
    const operationId = manual ? manualReceiptOperationId(session.id) : manualReceiptRecoveryOperationId(session.id);
    const queued = await runtime.outboxOperation(operationId);
    if (!queued || queued.kind !== (manual ? "receipt_manual_draft_create" : "receipt_manual_intake_recover")) {
      runtime.setMessage("The saved purchase needs recovery before it can be submitted.");
      return;
    }
    if (queued.state === "failed") {
      runtime.setMessage("Review the rejected manual purchase in Kitchen before starting again.");
      return;
    }
    const dispatched = await runtime.replayThroughOperation(operationId);
    await runtime.refreshLocal();
    if (runtime.activeSessionId() !== session.id) return;
    if (dispatched?.kind === "receipt_manual_draft_create" || dispatched?.kind === "receipt_manual_intake_recover") {
      const draft = dispatched.result as ReviewDraft;
      if (runtime.activeDraftId() === draft.id && runtime.isIntakeCurrent()) runtime.setScreen("review");
      return;
    }
    const remaining = await runtime.outboxOperation(operationId);
    runtime.setMessage(remaining?.state === "failed"
      ? "Review the rejected manual purchase in Kitchen."
      : "Manual purchase saved locally and queued for retry.");
  }

  async function retryManualPurchase(): Promise<void> {
    await replayManualPurchase(runtime.currentSession());
  }

  async function applyReconciledDraft(session: ReceiptSessionRow, operation: OutboxRecord, draft: ReviewDraft): Promise<void> {
    const sessionId = session.id;
    const nextSession = await runtime.reconcileReceiptDraft(sessionId, operation.operation_id, draft, {
      source_uri: session.source_uri,
      source_name: session.source_name,
      payload_json: operation.payload_json,
      payload_hash: operation.payload_hash,
    });
    if (draft.status === "confirmed") {
      runtime.releaseReceiptSource(nextSession.source_uri);
      if (runtime.activeSessionId() === sessionId) runtime.clearConfirmedReceipt();
      await runtime.refreshLocal();
      await runtime.refreshRemote();
      return;
    }
    await runtime.refreshLocal();
    if (runtime.activeSessionId() === sessionId) {
      runtime.setActiveSession(nextSession);
      runtime.setActiveDraft(draft);
      if (runtime.isIntakeCurrent()) runtime.setScreen("review");
    }
  }

  async function checkManualRecovery(): Promise<ManualRecoveryCheck | null> {
    const session = runtime.currentSession();
    if (!session || isManualReceiptSource(session.source_uri) || session.status !== "selected" || session.server_draft_id) {
      throw new Error("Select a receipt image before recovering its failed analysis.");
    }
    if (session.source_uri === MISSING_RECEIPT_SOURCE_URI) throw new Error("Restore the receipt image first.");
    if (await runtime.outboxOperation(manualReceiptRecoveryOperationId(session.id))) {
      throw new Error("This receipt already has a queued manual recovery. Retry it instead.");
    }
    const intake = await runtime.fetchIntakeStatus(session.id);
    if (intake.intakeId !== session.id || (intake.state !== "failed" && !(intake.state === "completed" && intake.draftId))) {
      throw new Error("Manual recovery is available only after the server reports failed receipt analysis.");
    }
    if (intake.originalSha256 !== receiptOriginalDigest(session.source_uri)) {
      throw new Error("The HEIC original differs from the accepted receipt.");
    }
    const operationId = `receipt-draft:${session.id}`;
    const image = await runtime.outboxOperation(operationId);
    if (!image || (image.kind !== "receipt_draft_create" && image.kind !== "receipt_native_create") || image.state === "sending") {
      throw new Error("Receipt analysis must finish before manual recovery can be queued.");
    }
    const current = runtime.currentSession();
    if (runtime.activeSessionId() !== session.id || current?.id !== session.id || current.source_uri !== session.source_uri || current.source_name !== session.source_name) {
      throw new Error("The selected receipt changed.");
    }
    if (intake.state === "completed" && intake.draftId) {
      if (image.kind === "receipt_native_create" || intake.nativeFingerprint !== undefined) {
        if (!matchingNativeSubmission(session, image, intake)) {
          throw new Error("The completed analysis does not match the queued Android receipt. The saved attempt was kept.");
        }
        if (runtime.receiptSourceAvailable(session.source_uri)
          && !runtime.matchesAcceptedReceiptSource(session.source_uri, intake.source)) {
          throw new Error("The retained image differs from the accepted receipt. Restore the original image before recovery.");
        }
      }
      const draft = await runtime.fetchDraft(intake.draftId);
      if (draft.id !== intake.draftId) throw new Error("The completed receipt review identity changed.");
      const selected = runtime.currentSession();
      if (runtime.activeSessionId() !== session.id || selected?.id !== session.id || selected.source_uri !== session.source_uri || selected.source_name !== session.source_name) {
        throw new Error("The selected receipt changed.");
      }
      await applyReconciledDraft(session, image, draft);
      if (draft.status !== "confirmed" && runtime.activeSessionId() === session.id) {
        runtime.setMessage("Receipt analysis completed on the server. Review its lines before confirming.");
      }
      return null;
    }
    if (image.kind === "receipt_draft_create" && image.payload_json !== canonicalPayloadJson({ sessionId: session.id, uri: session.source_uri, originalName: session.source_name })) {
      throw new Error("The selected receipt image differs from the original analysis source. Retry the original analysis before manual recovery.");
    }
    // The recovery endpoint verifies the retained server media. Verify the local copy too when it still exists.
    const local = runtime.receiptSourceAvailable(session.source_uri);
    if (local && !runtime.matchesAcceptedReceiptSource(session.source_uri, intake.source)) {
      throw new Error("The retained image could not be verified against the receipt accepted by the server. Restore the accepted image before manual recovery.");
    }
    return local ? recoveryEvidence(session, image, intake) : { rows: [] };
  }

  async function submitManualPurchase(evidence: ManualReceiptEvidence): Promise<void> {
    const current = runtime.currentSession();
    if (current && !isManualReceiptSource(current.source_uri)) {
      if (!await checkManualRecovery()) return;
      const next = await runtime.queueManualRecovery(current.id, evidence, { uri: current.source_uri, name: current.source_name });
      if (runtime.activeSessionId() === current.id) runtime.setActiveSession(next);
      await runtime.refreshLocal();
      await replayManualPurchase(next);
      return;
    }
    if (current) throw new Error("Finish the active receipt first.");
    const previous = runtime.beginSessionTransition();
    let next: ReceiptSessionRow;
    try {
      next = await runtime.createManualSession(evidence);
    } catch (reason) {
      runtime.restoreSessionTransition(previous);
      throw reason;
    }
    runtime.activateSession(next);
    await runtime.refreshLocal();
    await replayManualPurchase(next);
  }

  function showPendingReceiptIntake(sessionId: string, intake: ReceiptIntakeStatus): void {
    if (runtime.activeSessionId() !== sessionId) return;
    runtime.setMessage(
      intake.state === "failed"
        ? "Receipt analysis needs review before it can be tried again."
        : "Receipt analysis is processing and will resume automatically.",
    );
  }

  async function analyzeReceipt(purchaseDay?: string): Promise<void> {
    const session = runtime.currentSession();
    if (!session || isManualReceiptSource(session.source_uri)) return;
    const sessionId = session.id;
    if (session.source_uri === MISSING_RECEIPT_SOURCE_URI) throw new Error("Restore the receipt image first.");
    if (await runtime.outboxOperation(manualReceiptRecoveryOperationId(sessionId))) {
      await replayManualPurchase(session);
      return;
    }
    const operationId = `receipt-draft:${sessionId}`;
    const payload: ReceiptDraftCreatePayload = {
      sessionId,
      uri: session.source_uri,
      originalName: session.source_name,
    };
    const existing = await runtime.outboxOperation(operationId);
    // A previous upload can still be reconciled from the server without a local original.
    if (!existing && receiptOriginalDigest(session.source_uri) && !runtime.receiptSourceAvailable(session.source_uri + ".heic")) {
      throw new Error("Restore the missing HEIC original before starting receipt analysis.");
    }
    let savedAttemptNotice: string | null = null;
    if (existing?.kind === "receipt_draft_create" || existing?.kind === "receipt_native_create") {
      let savedPayload: unknown;
      try {
        savedPayload = JSON.parse(existing.payload_json) as unknown;
      } catch {
        throw new Error("The saved receipt analysis is invalid. Use manual receipt recovery.");
      }
      if (!savedPayload || typeof savedPayload !== "object" || Array.isArray(savedPayload)) {
        throw new Error("The saved receipt analysis is invalid. Use manual receipt recovery.");
      }
      const saved = savedPayload as Record<string, unknown>;
      if ((existing.kind === "receipt_native_create") !== Object.prototype.hasOwnProperty.call(saved, "nativeSubmission")) {
        throw new Error("The queued receipt type does not match its saved evidence.");
      }
      if (existing.kind === "receipt_native_create") {
        const parsedSubmission = androidReceiptObservationSubmissionSchema.safeParse(saved.nativeSubmission);
        if (!parsedSubmission.success || saved.sessionId !== sessionId
          || saved.uri !== session.source_uri || saved.originalName !== session.source_name
          || parsedSubmission.data.intakeId !== sessionId) {
          throw new Error("The saved OCR attempt no longer matches this receipt image. Use manual recovery or start a new receipt.");
        }
        const submission = parsedSubmission.data;
        const currentDigest = runtime.digestReceiptSource?.(session.source_uri);
        if (currentDigest && (currentDigest.sha256 !== submission.imageSha256
          || currentDigest.sizeBytes !== submission.imageSizeBytes)) {
          throw new Error("The retained receipt image changed after OCR. Use manual receipt recovery.");
        }
        payload.nativeSubmission = submission;
        const savedPurchaseDay = submission.purchasedAt.slice(0, 10);
        if (purchaseDay?.trim() && purchaseDay.trim() !== savedPurchaseDay) {
          savedAttemptNotice = `The saved OCR attempt keeps its original purchase date, ${savedPurchaseDay}.`;
        }
      } else if (existing.payload_json !== canonicalPayloadJson(payload)) {
        if (existing.state === "sending") {
          runtime.setMessage("Receipt analysis is already in progress.");
          return;
        }
        let acceptedDraft: ReviewDraft | null;
        try {
          acceptedDraft = await runtime.retryAcceptedReceiptIntake(sessionId);
        } catch (reason) {
          if (reason instanceof ReceiptIntakePendingError) {
            showPendingReceiptIntake(sessionId, reason.intake);
            return;
          }
          throw reason;
        }
        if (acceptedDraft) {
          await applyReconciledDraft(session, existing, acceptedDraft);
          return;
        }
        await runtime.replaceQueuedReceiptDraftSource(operationId, payload);
      }
    } else if (!existing && runtime.recognizeReceiptImage && runtime.digestReceiptSource) {
      if (!purchaseDay?.trim()) {
        throw new Error("Enter the purchase date shown on the receipt before analysis.");
      }
      verifiedPurchaseDay(purchaseDay.trim());
      const native = await runtime.recognizeReceiptImage(session.source_uri);
      if (runtime.activeSessionId() !== sessionId || runtime.currentSession()?.source_uri !== session.source_uri) return;
      const sourceDigest = runtime.digestReceiptSource(session.source_uri);
      payload.nativeSubmission = createNativeReceiptSubmission({
        intakeId: sessionId,
        purchaseDay: purchaseDay.trim(),
        sourceContentType: sourceDigest.contentType,
        sourceSha256: sourceDigest.sha256,
        sourceSizeBytes: sourceDigest.sizeBytes,
        native,
      });
    }

    const queued = await runtime.enqueueOperation({
      operationId,
      kind: payload.nativeSubmission ? "receipt_native_create" : "receipt_draft_create",
      payload,
    });
    await runtime.refreshLocal();
    let dispatched: ReplayDispatchResult | null;
    try {
      dispatched = await runtime.replayThroughOperation(queued.operation_id);
    } catch (reason) {
      if (reason instanceof ReceiptIntakePendingError) {
        showPendingReceiptIntake(sessionId, reason.intake);
        return;
      }
      throw reason;
    } finally {
      await runtime.refreshLocal();
    }
    if (!dispatched) {
      const remaining = await runtime.outboxOperation(operationId);
      if (runtime.activeSessionId() !== sessionId) return;
      runtime.setMessage(
        `${remaining?.state === "failed"
          ? "Receipt analysis needs review before it can be tried again."
          : "Receipt image retained locally and analysis queued for retry."}${savedAttemptNotice ? ` ${savedAttemptNotice}` : ""}`,
      );
      return;
    }
    if (dispatched.kind !== "receipt_draft_create") throw new Error("Unexpected receipt analysis replay result");
    const nextDraft = dispatched.result as ReviewDraft;
    if (savedAttemptNotice) runtime.setMessage(savedAttemptNotice);
    if (
      runtime.activeSessionId() === sessionId
      && runtime.activeDraftId() === nextDraft.id
      && runtime.isIntakeCurrent()
    ) {
      runtime.setScreen("review");
    }
  }

  return {
    startReceiptSession,
    recoverMissingDraft,
    submitManualPurchase,
    checkManualRecovery,
    retryManualPurchase,
    restoreReceiptSource,
    enqueueRecoveryUpload,
    submitRecoveryUpload,
    analyzeReceipt,
  };
}
