import { StatusBar } from "expo-status-bar";
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import * as ImagePicker from "expo-image-picker";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import type * as SQLite from "expo-sqlite";
import {
  evaluateReceiptIntegrity,
  receiptLineApprovalState,
  type ReceiptLineCandidate,
  type StocktakeItem,
  type StocktakeSession,
} from "@groceries/domain";
import { getMobileAccessContext } from "./src/accessContext";
import {
  applyStocktake,
  assignRecoveryCandidate,
  cancelStocktake,
  confirmDraft,
  chooseDraftLineSearchProduct,
  createStocktake,
  createImageDraft,
  correctStock,
  fetchHouseholdPantrySync,
  fetchHouseholdSnapshot,
  fetchDraft,
  fetchOpenStocktake,
  fetchProductDetail,
  fetchRecoveryPhotos,
  lookupDraftLineBarcode,
  mapUsdaFood,
  openLot,
  recoveryPhotoMediaSource,
  recordFreshnessAssessment,
  recordPrintedExpiry,
  refreshOpenPrices,
  rejectRecoveryCandidate,
  resolveDuplicateReview,
  resolveDraftLineProduct,
  searchDraftLineProducts,
  searchUsdaFoods,
  stockAction,
  undoMovement,
  updateStocktakeItem,
  updateDraftLineAmount,
  uploadRecoveryPhoto,
  type MovementItem,
  type ExternalProductCandidate,
  type MatchingMetrics,
  type PantryItem,
  type PriceHistoryItem,
  type ProductDetail,
  type ProductOption,
  type PurchaseItem,
  type RecoveryCandidate,
  type RecoveryPhoto,
  type ReviewDraft,
  type ConfirmDraftResult,
  type UsdaFoodCandidate,
} from "./src/api";
import {
  activeReceiptSession,
  clearOperation,
  completeReceiptSession,
  createReceiptSession,
  discardFailedOperation,
  enqueueOperation,
  markOperationFailed,
  markOperationPending,
  markOperationSending,
  markReceiptForReview,
  outboxOperation,
  pendingOutbox,
  householdSnapshotRevision,
  householdSyncRevision,
  readHouseholdReadCache,
  readPantryCache,
  recoverInterruptedOperations,
  recoverFailedReceiptConfirmation,
  receiptSession,
  replacePantryCache,
  replacePantryCacheFromSync,
  replaceCachedStocktake,
  replaceHouseholdSnapshotFromSync,
  renewReceiptConfirmationOperation,
  schemaVersion,
  unresolvedOutbox,
  type OutboxRow,
  type ReceiptSessionRow,
} from "./src/localDb";
import { openLocalDatabase } from "./src/localDb/database";
import { initializeHouseholdDatabase, subscribeToForegroundSync } from "./src/householdLifecycle";
import {
  confirmationSessionTransition,
  dispatchOutboxOperation,
  projectPendingStocktakeMutations,
  recoveryPhotoUploadPayload,
  replayOutboxRowsInOrder,
  replayFailureState,
  type ReplayDispatchResult,
} from "./src/outbox";
import { projectPendingPantryMutations } from "./src/pantryCache";
import { recoveryCropLayout } from "./src/recoveryCrop";
import { releaseRecoveryPhotoSource, retainRecoveryPhotoSource } from "./src/recoveryMedia";
import { retainReceiptSource } from "./src/receiptSource";
import {
  appendRecoveryPhotoForDraft,
  isActiveReceiptDraft,
  isActiveReceiptSession,
  replaceDraftForActiveDraft,
  replaceRecoveryPhotosForDraft,
} from "./src/receiptRecoveryState";

type Screen = "kitchen" | "intake" | "review" | "history" | "product" | "stocktake";
type PendingRecoveryUpload = {
  operationId: string;
  draftId: string;
  photoId: string;
  uri: string;
  originalName: string;
  state: "pending" | "failed";
};

function euro(minor: number): string {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(minor / 100);
}

function quantity(value: number, unit: string): string {
  const shown = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return unit === "piece" ? `${shown}×` : `${shown} ${unit}`;
}

function queuedChangeLabel(kind: string): string {
  if (kind === "receipt_draft_create") return "receipt analysis";
  if (kind === "confirm_purchase") return "receipt confirmation";
  if (kind === "receipt_duplicate_review") return "duplicate decision";
  if (kind === "receipt_line_amount") return "receipt amount edit";
  if (kind === "receipt_product_resolution") return "product match edit";
  if (kind === "receipt_barcode_lookup") return "barcode product match";
  if (kind === "receipt_external_product_choose") return "catalogue product match";
  if (kind === "receipt_recovery_photo_upload") return "recovery photo upload";
  if (kind === "receipt_recovery_assignment") return "recovery evidence assignment";
  if (kind === "receipt_recovery_rejection") return "recovery evidence rejection";
  if (kind === "stocktake_create") return "stocktake start";
  if (kind === "stocktake_apply") return "stocktake apply";
  if (kind === "stocktake_cancel") return "stocktake cancellation";
  if (kind === "stocktake_item_update") return "stocktake item update";
  if (kind === "consume") return "stock use";
  if (kind === "discard") return "stock discard";
  if (kind === "correction") return "stock correction";
  if (kind === "undo_movement") return "movement undo";
  if (kind === "open_lot") return "opened-state change";
  if (kind === "printed_expiry") return "printed-expiry change";
  if (kind === "freshness_assessment") return "freshness assessment";
  return kind.replaceAll("_", " ");
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function calendarDateLabel(value: string): string {
  const [year, month, day] = value.split("-");
  return year && month && day ? `${day}.${month}.${year}` : value;
}

function freshnessLabel(value: NonNullable<PantryItem["freshnessAssessment"]>["assessment"]): string {
  if (value === "use_soon") return "Use soon";
  return value === "fresh" ? "Fresh" : "Spoiled";
}

function isUnresolvedProductId(productId?: string): boolean {
  return !productId || productId.startsWith("ocr:") || productId.startsWith("fixture:");
}

function recoveryClientId(prefix: "photo" | "assignment"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isPendingReceiptLine(line: ReceiptLineCandidate): boolean {
  return line.confirmationState !== "confirmed";
}

function priceBasisLabel(item: PriceHistoryItem): string {
  const basis = item.basis;
  if (basis.kind === "line") return "receipt line";
  if (basis.kind === "package") return `${basis.packages} package${basis.packages === 1 ? "" : "s"}`;
  if (basis.kind === "piece") return `${basis.pieces} piece${basis.pieces === 1 ? "" : "s"}`;
  return quantity(basis.quantity.value, basis.quantity.unit);
}

function formatProductValue(value: unknown): string {
  if (value === null || value === undefined) return "Unknown";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value, null, 2) ?? String(value);
}

function operationId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function Button(props: { label: string; onPress: () => void; secondary?: boolean; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      style={[styles.button, props.secondary && styles.buttonSecondary, props.disabled && styles.buttonDisabled]}
    >
      <Text style={[styles.buttonText, props.secondary && styles.buttonTextSecondary]}>{props.label}</Text>
    </Pressable>
  );
}

export default function App() {
  const access = useMemo(() => getMobileAccessContext(), []);
  const [db, setDb] = useState<SQLite.SQLiteDatabase | null>(null);
  const [screen, setScreen] = useState<Screen>("kitchen");
  const [session, setSession] = useState<ReceiptSessionRow | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const sessionGenerationRef = useRef(0);
  const sessionTransitionRef = useRef(false);
  const [draft, setDraftState] = useState<ReviewDraft | null>(null);
  const activeDraftIdRef = useRef<string | null>(null);
  const [pantry, setPantry] = useState<PantryItem[]>([]);
  const [stocktake, setStocktake] = useState<StocktakeSession | null>(null);
  const [stocktakeInput, setStocktakeInput] = useState("");
  const [movements, setMovements] = useState<MovementItem[]>([]);
  const [purchases, setPurchases] = useState<PurchaseItem[]>([]);
  const [prices, setPrices] = useState<PriceHistoryItem[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [matchingMetrics, setMatchingMetrics] = useState<MatchingMetrics | null>(null);
  const [productDetail, setProductDetail] = useState<ProductDetail | null>(null);
  const [productReturnScreen, setProductReturnScreen] = useState<Screen>("kitchen");
  const [usdaQuery, setUsdaQuery] = useState("");
  const [usdaCandidates, setUsdaCandidates] = useState<UsdaFoodCandidate[]>([]);
  const [schema, setSchema] = useState("starting");
  const [pending, setPending] = useState(0);
  const [failedQueued, setFailedQueued] = useState(0);
  const [failedOperations, setFailedOperations] = useState<OutboxRow[]>([]);
  const [confirmationNeedsRecovery, setConfirmationNeedsRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showProductMatching, setShowProductMatching] = useState(false);
  const [matchingLineId, setMatchingLineId] = useState<string | null>(null);
  const [productSearch, setProductSearch] = useState("");
  const [correctionInputs, setCorrectionInputs] = useState<Record<string, string>>({});
  const [expiryInputs, setExpiryInputs] = useState<Record<string, string>>({});
  const [recoveryPhotos, setRecoveryPhotos] = useState<RecoveryPhoto[]>([]);
  const [recoveryUpload, setRecoveryUpload] = useState<PendingRecoveryUpload | null>(null);
  const appState = useRef(AppState.currentState);
  const stateRefreshTail = useRef<Promise<void>>(Promise.resolve());

  function setActiveSession(nextSession: ReceiptSessionRow | null) {
    sessionGenerationRef.current += 1;
    activeSessionIdRef.current = nextSession?.id ?? null;
    setSession(nextSession);
  }

  function setActiveDraft(nextDraft: ReviewDraft | null) {
    activeDraftIdRef.current = nextDraft?.id ?? null;
    setDraftState(nextDraft);
  }

  function updateActiveDraft(nextDraft: ReviewDraft) {
    setDraftState((current) => replaceDraftForActiveDraft(
      activeDraftIdRef.current,
      current,
      nextDraft,
    ));
  }

  function isCurrentReceiptDraft(sessionId: string, draftId: string): boolean {
    return isActiveReceiptDraft(
      activeSessionIdRef.current,
      activeDraftIdRef.current,
      sessionId,
      draftId,
    );
  }

  function serializeStateRefresh(work: () => Promise<void>): Promise<void> {
    const refresh = stateRefreshTail.current.catch(() => undefined).then(work);
    stateRefreshTail.current = refresh;
    return refresh;
  }

  async function refreshLocal(database: SQLite.SQLiteDatabase) {
    await serializeStateRefresh(async () => {
      const sessionGeneration = sessionGenerationRef.current;
      setSchema(await schemaVersion(database));
      const queued = await unresolvedOutbox(database, access);
      const failed = queued.filter((item) => item.state === "failed");
      setPending(queued.filter((item) => item.state === "pending").length);
      setFailedQueued(failed.length);
      setFailedOperations(failed);
      setPantry(projectPendingPantryMutations(await readPantryCache(database, access), queued));
      const cachedHousehold = await readHouseholdReadCache(database, access);
      if (cachedHousehold) {
        setStocktake(projectPendingStocktakeMutations(cachedHousehold.stocktake, queued));
        setMovements(cachedHousehold.movements);
        setPurchases(cachedHousehold.purchases);
        setPrices(cachedHousehold.prices);
        setProducts(cachedHousehold.products);
        setMatchingMetrics(cachedHousehold.matchingMetrics);
      }
      const currentSession = await activeReceiptSession(database, access);
      if (sessionGeneration === sessionGenerationRef.current && !sessionTransitionRef.current) {
        setActiveSession(currentSession);
        const recoveryRow = queued.find((item) => {
          if (item.kind !== "receipt_recovery_photo_upload") return false;
          try {
            return recoveryPhotoUploadPayload(item).draftId === currentSession?.server_draft_id;
          } catch {
            return false;
          }
        });
        if (recoveryRow) {
          const payload = recoveryPhotoUploadPayload(recoveryRow);
          setRecoveryUpload({
            operationId: recoveryRow.operation_id,
            ...payload,
            state: recoveryRow.state === "failed" ? "failed" : "pending",
          });
        } else {
          setRecoveryUpload(null);
        }
        if (!currentSession?.confirm_operation_id) {
          setConfirmationNeedsRecovery(false);
          return;
        }
        const confirmationOperation = queued.find((item) => item.operation_id === currentSession.confirm_operation_id);
        setConfirmationNeedsRecovery(confirmationOperation?.state === "failed");
      }
    });
  }

  async function refreshHouseholdPantry(database: SQLite.SQLiteDatabase) {
    await serializeStateRefresh(async () => {
      const knownRevision = await householdSyncRevision(database, access);
      const pantrySync = await fetchHouseholdPantrySync(knownRevision);
      if (pantrySync.changed) {
        if (!pantrySync.pantry) throw new Error("Household sync response omitted changed pantry data");
        await replacePantryCacheFromSync(database, access, pantrySync.pantry, pantrySync.revision);
      }
      const cachedPantry = pantrySync.changed ? pantrySync.pantry! : await readPantryCache(database, access);
      setPantry(projectPendingPantryMutations(cachedPantry, await unresolvedOutbox(database, access)));
    });
  }

  async function refreshRemote(database: SQLite.SQLiteDatabase) {
    await serializeStateRefresh(async () => {
      const knownRevision = await householdSnapshotRevision(database, access);
      const synced = await fetchHouseholdSnapshot(knownRevision);
      let snapshot = synced.snapshot;
      if (synced.changed) {
        if (!snapshot) throw new Error("Household snapshot response omitted changed data");
        await replaceHouseholdSnapshotFromSync(database, access, snapshot.pantry, {
          stocktake: snapshot.stocktake,
          movements: snapshot.movements,
          purchases: snapshot.purchases,
          prices: snapshot.prices,
          products: snapshot.products,
          matchingMetrics: snapshot.matchingMetrics,
        }, synced.revision);
      } else {
        const [pantry, cached] = await Promise.all([
          readPantryCache(database, access),
          readHouseholdReadCache(database, access),
        ]);
        if (!cached?.matchingMetrics) throw new Error("Household snapshot cache is incomplete for an unchanged revision");
        snapshot = { pantry, ...cached, matchingMetrics: cached.matchingMetrics };
      }
      const queued = await unresolvedOutbox(database, access);
      setPantry(projectPendingPantryMutations(snapshot.pantry, queued));
      setStocktake(projectPendingStocktakeMutations(snapshot.stocktake, queued));
      setMovements(snapshot.movements);
      setPurchases(snapshot.purchases);
      setPrices(snapshot.prices);
      setProducts(snapshot.products);
      setMatchingMetrics(snapshot.matchingMetrics);
    });
  }

  async function sendQueuedOperation(database: SQLite.SQLiteDatabase, row: OutboxRow): Promise<ReplayDispatchResult> {
    const claimed = await markOperationSending(database, access, row.operation_id);
    if (!claimed) throw new Error(`Queued operation ${row.operation_id} is no longer pending`);
    try {
      const dispatched = await dispatchOutboxOperation(row, {
        confirmPurchase: ({ draftId, reviewRevision, productMatchRevision, lineIds, operationId: op, eventAt }) =>
          confirmDraft({ id: draftId, reviewRevision, productMatchRevision }, op, lineIds, eventAt),
        createReceiptDraft: ({ sessionId, uri, originalName }) => createImageDraft({
          intakeId: sessionId,
          uri,
          originalName,
        }),
        resolveDuplicateReview: ({ draftId, action, reviewRevision, operationId: op, eventAt }) =>
          resolveDuplicateReview({ id: draftId, reviewRevision }, action, op, eventAt),
        updateDraftLineAmount: ({ draftId, lineId, paidMinor, reviewRevision, operationId: op, eventAt }) =>
          updateDraftLineAmount({ id: draftId, reviewRevision }, lineId, paidMinor, op, eventAt),
        resolveDraftLineProduct: ({
          draftId,
          lineId,
          action,
          productId,
          reviewRevision,
          productMatchRevision,
          operationId: op,
          eventAt,
        }) => resolveDraftLineProduct(
          { id: draftId, reviewRevision, productMatchRevision },
          lineId,
          action === "match" ? { action, productId: productId! } : { action },
          op,
          eventAt,
        ),
        lookupDraftLineBarcode: ({
          draftId,
          lineId,
          barcode,
          barcodeType,
          reviewRevision,
          productMatchRevision,
          operationId: op,
          eventAt,
        }) => lookupDraftLineBarcode(
          draftId,
          lineId,
          barcode,
          barcodeType,
          { operationId: op, eventAt, reviewRevision, productMatchRevision },
        ),
        chooseDraftLineSearchProduct: ({
          draftId,
          lineId,
          barcode,
          reviewRevision,
          productMatchRevision,
          operationId: op,
          eventAt,
        }) => chooseDraftLineSearchProduct(
          draftId,
          lineId,
          barcode,
          { operationId: op, eventAt, reviewRevision, productMatchRevision },
        ),
        uploadRecoveryPhoto: ({ draftId, photoId, uri, originalName }) => uploadRecoveryPhoto({
          draftId,
          photoId,
          uri,
          originalName,
        }),
        assignRecoveryCandidate: ({
          draftId,
          photoId,
          candidateId,
          assignmentId,
          lineId,
          productId,
          reviewRevision,
          productMatchRevision,
          operationId: op,
          eventAt,
        }) => assignRecoveryCandidate({
          draftId,
          photoId,
          candidateId,
          assignmentId,
          lineId,
          productId,
          reviewRevision,
          productMatchRevision,
          operationId: op,
          eventAt,
        }),
        rejectRecoveryCandidate: ({
          draftId,
          photoId,
          candidateId,
          reviewRevision,
          productMatchRevision,
          operationId: op,
          eventAt,
        }) => rejectRecoveryCandidate({
          draftId,
          photoId,
          candidateId,
          reviewRevision,
          productMatchRevision,
          operationId: op,
          eventAt,
        }),
        createStocktake: ({ sessionId, locationScope }) => createStocktake({ sessionId, locationScope }),
        applyStocktake: (args) => applyStocktake(args),
        cancelStocktake: ({ sessionId }) => cancelStocktake(sessionId),
        updateStocktakeItem: (args) => updateStocktakeItem(args),
        stockAction: (args) => stockAction(args),
        correctStock: (args) => correctStock(args),
        undoMovement: ({ movementId, operationId: op, eventAt }) => undoMovement(movementId, op, eventAt),
        openLot: (args) => openLot(args),
        recordPrintedExpiry: (args) => recordPrintedExpiry(args),
        recordFreshnessAssessment: (args) => recordFreshnessAssessment(args),
      });

      if (dispatched.kind === "receipt_draft_create") {
        const nextDraft = dispatched.result as ReviewDraft;
        await markReceiptForReview(database, access, {
          sessionId: dispatched.payload.sessionId,
          serverDraftId: nextDraft.id,
        });
        const [nextSession, currentSession] = await Promise.all([
          receiptSession(database, access, dispatched.payload.sessionId),
          activeReceiptSession(database, access),
        ]);
        if (
          isActiveReceiptSession(activeSessionIdRef.current, dispatched.payload.sessionId)
          && currentSession?.id === dispatched.payload.sessionId
          && nextSession?.server_draft_id === nextDraft.id
        ) {
          setActiveDraft(nextDraft);
          setActiveSession(nextSession);
        }
      } else if (dispatched.kind === "confirm_purchase") {
        const result = dispatched.result as ConfirmDraftResult;
        await replacePantryCache(database, access, result.pantry);
        if (confirmationSessionTransition(result) === "renew") {
          await renewReceiptConfirmationOperation(database, access, dispatched.payload.sessionId);
        } else {
          await completeReceiptSession(database, access, dispatched.payload.sessionId);
          if (isActiveReceiptDraft(
            activeSessionIdRef.current,
            activeDraftIdRef.current,
            dispatched.payload.sessionId,
            dispatched.payload.draftId,
          )) {
            setActiveDraft(null);
            setActiveSession(null);
            setRecoveryPhotos([]);
            setRecoveryUpload(null);
            setMessage("Purchase saved to Kitchen");
            setScreen("kitchen");
          }
        }
      } else if (dispatched.kind === "stocktake_create") {
        await replaceCachedStocktake(
          database,
          access,
          dispatched.result as Awaited<ReturnType<typeof createStocktake>>,
        );
      } else if (dispatched.kind === "stocktake_apply") {
        const result = dispatched.result as Awaited<ReturnType<typeof applyStocktake>>;
        await replacePantryCache(database, access, result.pantry);
        await replaceCachedStocktake(database, access, null);
      } else if (dispatched.kind === "stocktake_cancel") {
        await replaceCachedStocktake(database, access, null);
      } else if (dispatched.kind === "stocktake_item_update") {
        await replaceCachedStocktake(
          database,
          access,
          dispatched.result as Awaited<ReturnType<typeof updateStocktakeItem>>,
        );
      } else if (dispatched.kind === "stock_action" || dispatched.kind === "stock_correction") {
        const result = dispatched.result as Awaited<ReturnType<typeof stockAction>>;
        await replacePantryCache(database, access, result.pantry);
      } else if (
        dispatched.kind === "receipt_duplicate_review"
        || dispatched.kind === "receipt_line_amount"
        || dispatched.kind === "receipt_product_resolution"
      ) {
        const updatedDraft = dispatched.result as ReviewDraft;
        updateActiveDraft(updatedDraft);
      } else if (
        dispatched.kind === "receipt_barcode_lookup"
        || dispatched.kind === "receipt_external_product_choose"
      ) {
        const result = dispatched.result as Awaited<ReturnType<typeof lookupDraftLineBarcode>>;
        updateActiveDraft(result.draft);
      } else if (
        dispatched.kind === "receipt_recovery_assignment"
        || dispatched.kind === "receipt_recovery_rejection"
      ) {
        const result = dispatched.result as { draft: ReviewDraft; recoveryPhotos: RecoveryPhoto[] };
        updateActiveDraft(result.draft);
        setRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
          activeDraftIdRef.current,
          result.draft.id,
          current,
          result.recoveryPhotos,
        ));
      } else if (dispatched.kind === "receipt_recovery_photo_upload") {
        const photo = dispatched.result as RecoveryPhoto;
        setRecoveryPhotos((current) => appendRecoveryPhotoForDraft(
          activeDraftIdRef.current,
          dispatched.payload.draftId,
          current,
          photo,
        ));
        setRecoveryUpload((current) => current?.operationId === row.operation_id ? null : current);
      } else {
        await replacePantryCache(database, access, dispatched.result as PantryItem[]);
      }
      await clearOperation(database, access, row.operation_id);
      if (dispatched.kind === "receipt_recovery_photo_upload") {
        releaseRecoveryPhotoSource(dispatched.payload.uri);
      }
      return dispatched;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      if (replayFailureState(reason) === "failed") {
        await markOperationFailed(database, access, row.operation_id, message);
      } else {
        await markOperationPending(database, access, row.operation_id, message);
      }
      throw reason;
    }
  }

  async function replayQueuedOperations(database: SQLite.SQLiteDatabase): Promise<{ succeeded: number; failed: number }> {
    return replayOutboxRowsInOrder(await pendingOutbox(database, access), (row) => sendQueuedOperation(database, row));
  }

  async function replayThroughOperation(
    database: SQLite.SQLiteDatabase,
    operationId: string,
  ): Promise<ReplayDispatchResult | null> {
    const rows = await pendingOutbox(database, access);
    for (const row of rows) {
      try {
        const dispatched = await sendQueuedOperation(database, row);
        if (row.operation_id === operationId) return dispatched;
      } catch {
        return null;
      }
    }
    return null;
  }

  async function queueReceiptReviewEdit(
    database: SQLite.SQLiteDatabase,
    kind: "receipt_duplicate_review" | "receipt_line_amount" | "receipt_product_resolution",
    payload: { draftId: string } & Record<string, unknown>,
  ): Promise<ReviewDraft | null> {
    const draftId = payload.draftId;
    const op = operationId(kind);
    const queued = await enqueueOperation(database, access, { operationId: op, kind, payload });
    const dispatched = await replayThroughOperation(database, queued.operation_id);
    if (dispatched) return dispatched.result as ReviewDraft;

    const remaining = await outboxOperation(database, access, queued.operation_id);
    if (activeDraftIdRef.current !== draftId) return null;
    if (remaining?.state === "failed") {
      try {
        updateActiveDraft(await fetchDraft(payload.draftId));
      } catch {
        // The durable failed row remains visible even if the conflict refresh is unavailable.
      }
      setMessage(`${queuedChangeLabel(kind)} needs review`);
    } else {
      setMessage(`${queuedChangeLabel(kind)} queued for retry`);
    }
    return null;
  }

  async function queueReceiptProductLookup(
    database: SQLite.SQLiteDatabase,
    kind: "receipt_barcode_lookup" | "receipt_external_product_choose",
    payload: {
      draftId: string;
      lineId: string;
      barcode: string;
      barcodeType?: "upc_e";
      reviewRevision: number;
      productMatchRevision: number;
    },
  ): Promise<Awaited<ReturnType<typeof lookupDraftLineBarcode>> | null> {
    const queued = await enqueueOperation(database, access, {
      operationId: operationId(kind),
      kind,
      payload,
    });
    const dispatched = await replayThroughOperation(database, queued.operation_id);
    if (dispatched) return dispatched.result as Awaited<ReturnType<typeof lookupDraftLineBarcode>>;

    const remaining = await outboxOperation(database, access, queued.operation_id);
    if (activeDraftIdRef.current !== payload.draftId) return null;
    if (remaining?.state === "failed") {
      try {
        updateActiveDraft(await fetchDraft(payload.draftId));
      } catch {
        // The durable failed row remains visible even if the conflict refresh is unavailable.
      }
      setMessage(`${queuedChangeLabel(kind)} needs review`);
    } else {
      setMessage(`${queuedChangeLabel(kind)} queued for retry`);
    }
    return null;
  }

  async function queueRecoveryEvidenceMutation(
    database: SQLite.SQLiteDatabase,
    kind: "receipt_recovery_assignment" | "receipt_recovery_rejection",
    payload: { draftId: string } & Record<string, unknown>,
  ): Promise<boolean> {
    const queued = await enqueueOperation(database, access, {
      operationId: operationId(kind),
      kind,
      payload,
    });
    const dispatched = await replayThroughOperation(database, queued.operation_id);
    if (dispatched) return true;

    const remaining = await outboxOperation(database, access, queued.operation_id);
    if (activeDraftIdRef.current !== payload.draftId) return false;
    if (remaining?.state === "failed") {
      try {
        const [updatedDraft, updatedRecoveryPhotos] = await Promise.all([
          fetchDraft(payload.draftId),
          fetchRecoveryPhotos(payload.draftId),
        ]);
        if (activeDraftIdRef.current !== payload.draftId) return false;
        updateActiveDraft(updatedDraft);
        setRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
          activeDraftIdRef.current,
          payload.draftId,
          current,
          updatedRecoveryPhotos,
        ));
      } catch {
        // The durable failed row remains visible even if the conflict refresh is unavailable.
      }
      setMessage(`${queuedChangeLabel(kind)} needs review`);
    } else {
      setMessage(`${queuedChangeLabel(kind)} queued for retry`);
    }
    return false;
  }

  async function synchronizeHouseholdState(database: SQLite.SQLiteDatabase): Promise<{ succeeded: number; failed: number }> {
    const replay = await replayQueuedOperations(database);
    await refreshLocal(database);
    await refreshRemote(database);
    return replay;
  }

  async function refreshAfterFailedOperation(database: SQLite.SQLiteDatabase, row: OutboxRow | null): Promise<void> {
    if (row?.state !== "failed") return;
    if (row.kind === "stocktake_item_update" || row.kind === "stocktake_cancel") {
      try {
        await replaceCachedStocktake(database, access, await fetchOpenStocktake());
        if (row.kind === "stocktake_cancel") await refreshHouseholdPantry(database);
      } catch {
        // The failed outbox row remains the durable recovery signal if refresh also fails.
      }
      return;
    }
    try {
      await refreshHouseholdPantry(database);
    } catch {
      // The failed outbox row remains the durable recovery signal if refresh also fails.
    }
  }

  useEffect(() => {
    let active = true;
    void initializeHouseholdDatabase<SQLite.SQLiteDatabase>({
      openDatabase: openLocalDatabase,
      isActive: () => active,
      recoverInterruptedOperations: (database) => recoverInterruptedOperations(database, access),
      refreshLocal,
      replayQueuedOperations,
      refreshRemote,
      onDatabase: setDb,
      onError: (reason) => setError(reason instanceof Error ? reason.message : String(reason)),
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!db) return;
    return subscribeToForegroundSync({
      appState: AppState,
      appStateRef: appState,
      activeState: "active",
      database: db,
      synchronize: synchronizeHouseholdState,
      onError: (reason) => setError(reason instanceof Error ? reason.message : String(reason)),
    });
  }, [db]);

  useEffect(() => {
    if (screen !== "review" || !draft?.id || !session || draft.id !== session.server_draft_id) return;
    const sessionId = session.id;
    let active = true;
    fetchRecoveryPhotos(draft.id)
      .then((photos) => {
        if (active && isCurrentReceiptDraft(sessionId, draft.id)) {
          setRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
            activeDraftIdRef.current,
            draft.id,
            current,
            photos,
          ));
        }
      })
      .catch((reason: unknown) => {
        if (active && isCurrentReceiptDraft(sessionId, draft.id)) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      });
    return () => {
      active = false;
    };
  }, [screen, draft?.id, session?.id, session?.server_draft_id]);

  const reversedMovementIds = useMemo(
    () => new Set(movements.map((movement) => movement.reversesMovementId).filter((id): id is string => Boolean(id))),
    [movements],
  );
  const undoableMovement = movements.find(
    (movement) =>
      (movement.kind === "consume" || movement.kind === "discard" || movement.kind === "correction") &&
      !reversedMovementIds.has(movement.id),
  );
  const productOptions = useMemo(() => {
    const options = new Map(products.map((product) => [product.id, product]));
    for (const line of draft?.lines ?? []) {
      if (line.role !== "stock" || !line.productId || isUnresolvedProductId(line.productId)) continue;
      if (!options.has(line.productId)) {
        options.set(line.productId, { id: line.productId, kind: "packaged", displayName: line.rawText });
      }
    }
    return [...options.values()];
  }, [products, draft]);

  async function withBusy(work: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await work();
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function startReceiptSession(asset: ImagePicker.ImagePickerAsset) {
    if (!db) return;
    const retained = retainReceiptSource({
      uri: asset.uri,
      name: asset.fileName ?? `receipt-${Date.now()}.jpg`,
    });
    const previousSessionId = activeSessionIdRef.current;
    const previousDraftId = activeDraftIdRef.current;
    sessionTransitionRef.current = true;
    sessionGenerationRef.current += 1;
    activeSessionIdRef.current = null;
    activeDraftIdRef.current = null;
    let next: ReceiptSessionRow;
    try {
      next = await createReceiptSession(db, access, {
        uri: retained.uri,
        name: retained.name,
      });
    } catch (reason) {
      sessionTransitionRef.current = false;
      sessionGenerationRef.current += 1;
      activeSessionIdRef.current = previousSessionId;
      activeDraftIdRef.current = previousDraftId;
      throw reason;
    }
    sessionTransitionRef.current = false;
    setActiveSession(next);
    setActiveDraft(null);
    setRecoveryPhotos([]);
    setRecoveryUpload(null);
    setScreen("intake");
    await refreshLocal(db);
  }

  async function chooseReceipt() {
    if (!db) return;
    await withBusy(async () => {
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 });
      if (result.canceled || !result.assets[0]) return;
      await startReceiptSession(result.assets[0]);
    });
  }

  async function takeReceipt() {
    if (!db) return;
    await withBusy(async () => {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) throw new Error("Camera permission is required to take a receipt photo.");
      const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 });
      if (result.canceled || !result.assets[0]) return;
      await startReceiptSession(result.assets[0]);
    });
  }

  function recoveryUploadForAsset(asset: ImagePicker.ImagePickerAsset): PendingRecoveryUpload {
    if (!draft) throw new Error("Receipt review is not available for recovery evidence");
    const photoId = recoveryClientId("photo");
    const originalName = asset.fileName ?? `packages-${Date.now()}.jpg`;
    const retained = retainRecoveryPhotoSource({ uri: asset.uri, originalName }, photoId);
    return {
      operationId: `recovery-photo-${photoId}`,
      draftId: draft.id,
      photoId,
      uri: retained.uri,
      originalName: retained.originalName,
      state: "pending",
    };
  }

  async function replayRecoveryUpload(upload: PendingRecoveryUpload): Promise<void> {
    if (!db) return;
    const dispatched = await replayThroughOperation(db, upload.operationId);
    await refreshLocal(db);
    if (dispatched?.kind === "receipt_recovery_photo_upload") {
      if (activeDraftIdRef.current === upload.draftId) {
        setMessage("Grouped package photo retained for recovery review");
      }
      return;
    }
    if (activeDraftIdRef.current !== upload.draftId) return;
    const remaining = await outboxOperation(db, access, upload.operationId);
    setMessage(
      remaining?.state === "failed"
        ? "Recovery photo upload needs review"
        : "Recovery photo retained locally and queued for retry",
    );
  }

  async function enqueueRecoveryUpload(asset: ImagePicker.ImagePickerAsset): Promise<void> {
    if (!db || !draft) return;
    const upload = recoveryUploadForAsset(asset);
    try {
      await enqueueOperation(db, access, {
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
      releaseRecoveryPhotoSource(upload.uri);
      throw reason;
    }
    if (activeDraftIdRef.current === upload.draftId) setRecoveryUpload(upload);
    await refreshLocal(db);
    await replayRecoveryUpload(upload);
  }

  async function submitRecoveryUpload(upload: PendingRecoveryUpload): Promise<boolean> {
    if (!db) return false;
    return withBusy(async () => {
      if (upload.state === "failed") {
        setMessage("This retained upload was rejected. Discard the failed change before choosing the photo again.");
        return;
      }
      await replayRecoveryUpload(upload);
    });
  }

  async function chooseRecoveryPhoto() {
    if (!draft) return;
    await withBusy(async () => {
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 });
      if (result.canceled || !result.assets[0]) return;
      await enqueueRecoveryUpload(result.assets[0]);
    });
  }

  async function takeRecoveryPhoto() {
    if (!draft) return;
    await withBusy(async () => {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) throw new Error("Camera permission is required to take a package photo.");
      const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 });
      if (result.canceled || !result.assets[0]) return;
      await enqueueRecoveryUpload(result.assets[0]);
    });
  }

  async function refreshRecoveryEvidence(): Promise<boolean> {
    if (!draft || !session || draft.id !== session.server_draft_id) return false;
    const sessionId = session.id;
    const draftId = draft.id;
    return withBusy(async () => {
      const photos = await fetchRecoveryPhotos(draftId);
      if (!isCurrentReceiptDraft(sessionId, draftId)) return;
      setRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
        activeDraftIdRef.current,
        draftId,
        current,
        photos,
      ));
      if (activeDraftIdRef.current === draftId) setMessage("Recovery evidence refreshed");
    });
  }

  async function assignRecoveryEvidence(args: {
    photo: RecoveryPhoto;
    candidate: RecoveryCandidate;
    line: ReceiptLineCandidate;
    productId: string;
  }): Promise<boolean> {
    if (!db || !draft || !session || draft.id !== session.server_draft_id) return false;
    const sessionId = session.id;
    const draftId = draft.id;
    let assigned = false;
    const completed = await withBusy(async () => {
      assigned = await queueRecoveryEvidenceMutation(db, "receipt_recovery_assignment", {
        draftId,
        photoId: args.photo.clientPhotoId,
        candidateId: args.candidate.clientCandidateId,
        assignmentId: recoveryClientId("assignment"),
        lineId: args.line.id,
        productId: args.productId,
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
      });
      if (!assigned || !isCurrentReceiptDraft(sessionId, draftId)) return;
      setMessage(`Assigned package evidence to ${args.line.rawText}`);
    });
    return completed && assigned;
  }

  async function rejectRecoveryEvidence(photo: RecoveryPhoto, candidate: RecoveryCandidate): Promise<boolean> {
    if (!db || !draft || !session || draft.id !== session.server_draft_id) return false;
    const sessionId = session.id;
    const draftId = draft.id;
    let rejected = false;
    const completed = await withBusy(async () => {
      rejected = await queueRecoveryEvidenceMutation(db, "receipt_recovery_rejection", {
        draftId,
        photoId: photo.clientPhotoId,
        candidateId: candidate.clientCandidateId,
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
      });
      if (!rejected || !isCurrentReceiptDraft(sessionId, draftId)) return;
      setMessage("Package detection rejected");
    });
    return completed && rejected;
  }

  async function analyzeReceipt() {
    if (!db || !session) return;
    const sessionId = session.id;
    await withBusy(async () => {
      const operationId = `receipt-draft:${sessionId}`;
      const queued = await enqueueOperation(db, access, {
        operationId,
        kind: "receipt_draft_create",
        payload: {
          sessionId,
          uri: session.source_uri,
          originalName: session.source_name,
        },
      });
      await refreshLocal(db);
      let dispatched: ReplayDispatchResult | null;
      try {
        dispatched = await replayThroughOperation(db, queued.operation_id);
      } finally {
        await refreshLocal(db);
      }
      if (!dispatched) {
        const remaining = await outboxOperation(db, access, operationId);
        if (!isActiveReceiptSession(activeSessionIdRef.current, sessionId)) return;
        setMessage(
          remaining?.state === "failed"
            ? "Receipt analysis needs review before it can be tried again."
            : "Receipt image retained locally and analysis queued for retry.",
        );
        return;
      }
      if (dispatched.kind !== "receipt_draft_create") throw new Error("Unexpected receipt analysis replay result");
      const nextDraft = dispatched.result as ReviewDraft;
      if (isActiveReceiptSession(activeSessionIdRef.current, sessionId) && activeDraftIdRef.current === nextDraft.id) {
        setScreen("review");
      }
    });
  }

  async function saveReviewedAmount(line: ReceiptLineCandidate, paidMinor: number) {
    if (!db || !draft || !session || draft.id !== session.server_draft_id) return;
    const sessionId = session.id;
    const draftId = draft.id;
    await withBusy(async () => {
      const updated = await queueReceiptReviewEdit(db, "receipt_line_amount", {
        draftId,
        lineId: line.id,
        paidMinor,
        reviewRevision: draft.reviewRevision,
      });
      if (!updated || !isCurrentReceiptDraft(sessionId, draftId)) return;
      updateActiveDraft(updated);
      setMessage(`Reviewed ${line.rawText}`);
    });
  }

  async function rememberProductIdentity(line: ReceiptLineCandidate) {
    if (!db || !draft || !session || draft.id !== session.server_draft_id) return;
    const sessionId = session.id;
    const draftId = draft.id;
    await withBusy(async () => {
      const updated = await queueReceiptReviewEdit(db, "receipt_product_resolution", {
        draftId,
        lineId: line.id,
        action: "create",
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
      });
      if (!updated || !isCurrentReceiptDraft(sessionId, draftId)) return;
      updateActiveDraft(updated);
      setProductDetail(null);
      setMatchingLineId(null);
      setMessage(`${line.rawText} will be remembered after purchase confirmation`);
    });
  }

  async function rememberGenericProductIdentity(line: ReceiptLineCandidate) {
    if (!db || !draft || !session || draft.id !== session.server_draft_id) return;
    const sessionId = session.id;
    const draftId = draft.id;
    await withBusy(async () => {
      const updated = await queueReceiptReviewEdit(db, "receipt_product_resolution", {
        draftId,
        lineId: line.id,
        action: "create_generic",
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
      });
      if (!updated || !isCurrentReceiptDraft(sessionId, draftId)) return;
      updateActiveDraft(updated);
      setProductDetail(null);
      setMatchingLineId(null);
      setMessage(`${line.rawText} will be saved as a generic food after purchase confirmation`);
    });
  }

  async function matchProductIdentity(line: ReceiptLineCandidate, product: ProductOption) {
    if (!db || !draft || !session || draft.id !== session.server_draft_id) return;
    const sessionId = session.id;
    const draftId = draft.id;
    await withBusy(async () => {
      const updated = await queueReceiptReviewEdit(db, "receipt_product_resolution", {
        draftId,
        lineId: line.id,
        action: "match",
        productId: product.id,
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
      });
      if (!updated || !isCurrentReceiptDraft(sessionId, draftId)) return;
      updateActiveDraft(updated);
      const detail = await fetchProductDetail(product.id);
      if (!isCurrentReceiptDraft(sessionId, draftId)) return;
      setProductDetail(detail);
      setMatchingLineId(null);
      setProductSearch("");
      setMessage(`Matched ${line.rawText} to ${product.displayName}`);
    });
  }

  async function lookupProductBarcode(line: ReceiptLineCandidate, barcode: string, barcodeType?: "upc_e") {
    if (!db || !draft || !session || draft.id !== session.server_draft_id) return;
    const sessionId = session.id;
    const draftId = draft.id;
    await withBusy(async () => {
      const result = await queueReceiptProductLookup(db, "receipt_barcode_lookup", {
        draftId,
        lineId: line.id,
        barcode,
        ...(barcodeType ? { barcodeType } : {}),
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
      });
      if (!result || !isCurrentReceiptDraft(sessionId, draftId)) return;
      updateActiveDraft(result.draft);
      setProductDetail(result.product ?? null);
      setMatchingLineId(null);
      if (result.product) {
        setMessage(`Exact GTIN match · ${result.product.product.displayName}${result.cacheHit ? " · cached" : ""}`);
      } else {
        setMessage(`No exact product record for ${barcode}. ${line.rawText} remains unresolved.`);
      }
    });
  }

  async function searchExternalProducts(line: ReceiptLineCandidate, query: string): Promise<ExternalProductCandidate[]> {
    if (!draft || !session || draft.id !== session.server_draft_id) return [];
    const sessionId = session.id;
    const draftId = draft.id;
    let found: ExternalProductCandidate[] = [];
    await withBusy(async () => {
      const result = await searchDraftLineProducts(draftId, line.id, query);
      if (!isCurrentReceiptDraft(sessionId, draftId)) return;
      found = result.products;
      setMessage(`${found.length} Open Food Facts candidate${found.length === 1 ? "" : "s"} found${result.cacheHit ? " · cached" : ""}`);
    });
    return found;
  }

  async function chooseExternalProduct(line: ReceiptLineCandidate, product: ExternalProductCandidate) {
    if (!db || !draft || !session || draft.id !== session.server_draft_id) return;
    const sessionId = session.id;
    const draftId = draft.id;
    await withBusy(async () => {
      const result = await queueReceiptProductLookup(db, "receipt_external_product_choose", {
        draftId,
        lineId: line.id,
        barcode: product.barcode,
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
      });
      if (!result || !isCurrentReceiptDraft(sessionId, draftId)) return;
      updateActiveDraft(result.draft);
      setProductDetail(result.product ?? null);
      setMatchingLineId(null);
      setMessage(result.product
        ? `Selected exact catalogue match · ${result.product.product.displayName}`
        : `The catalogue record for ${product.barcode} could not be verified. The line remains unresolved.`);
    });
  }

  async function rejectProductIdentity(line: ReceiptLineCandidate) {
    if (!db || !draft || !session || draft.id !== session.server_draft_id) return;
    const sessionId = session.id;
    const draftId = draft.id;
    await withBusy(async () => {
      const updated = await queueReceiptReviewEdit(db, "receipt_product_resolution", {
        draftId,
        lineId: line.id,
        action: "reject",
        reviewRevision: draft.reviewRevision,
        productMatchRevision: draft.productMatchRevision,
      });
      if (!updated || !isCurrentReceiptDraft(sessionId, draftId)) return;
      updateActiveDraft(updated);
      if (recoveryPhotos.length > 0) {
        const photos = await fetchRecoveryPhotos(draftId);
        if (!isCurrentReceiptDraft(sessionId, draftId)) return;
        setRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
          activeDraftIdRef.current,
          draftId,
          current,
          photos,
        ));
      }
      setProductDetail(null);
      setMatchingLineId(line.id);
      setProductSearch("");
      setMessage(`${line.rawText} marked as the wrong product`);
    });
  }

  async function openProductDetail(productId: string, returnTo: Screen) {
    await withBusy(async () => {
      const detail = await fetchProductDetail(productId);
      setProductDetail(detail);
      setProductReturnScreen(returnTo);
      setUsdaQuery(detail.product.displayName);
      setUsdaCandidates([]);
      setScreen("product");
    });
  }

  async function refreshProductPrices() {
    if (!productDetail) return;
    await withBusy(async () => {
      setProductDetail(await refreshOpenPrices(productDetail.product.id));
      setMessage("Public price observations refreshed");
    });
  }

  async function searchGenericFood() {
    if (!productDetail) return;
    await withBusy(async () => {
      const candidates = await searchUsdaFoods(productDetail.product.id, usdaQuery);
      setUsdaCandidates(candidates);
      setMessage(`${candidates.length} USDA food candidate${candidates.length === 1 ? "" : "s"} found`);
    });
  }

  async function selectGenericFood(candidate: UsdaFoodCandidate) {
    if (!productDetail) return;
    await withBusy(async () => {
      setProductDetail(await mapUsdaFood(productDetail.product.id, candidate.fdcId));
      setUsdaCandidates([]);
      setMessage(`USDA mapping saved · ${candidate.description}`);
    });
  }

  async function resumeReview() {
    if (!db || !session?.server_draft_id) {
      setScreen("intake");
      return;
    }
    const sessionId = session.id;
    const draftId = session.server_draft_id;
    await withBusy(async () => {
      const [nextDraft, currentSession] = await Promise.all([
        fetchDraft(draftId),
        activeReceiptSession(db, access),
      ]);
      if (
        !isActiveReceiptSession(activeSessionIdRef.current, sessionId)
        || currentSession?.id !== sessionId
        || currentSession.server_draft_id !== draftId
      ) return;
      setActiveSession(currentSession);
      setActiveDraft(nextDraft);
      setScreen("review");
    });
  }

  async function confirmPurchase() {
    if (!db || !draft || !session?.server_draft_id || !session.confirm_operation_id) return;
    if (draft.id !== session.server_draft_id) return;
    const sessionId = session.id;
    const draftId = draft.id;
    const confirmationOperationId = session.confirm_operation_id;
    if (!isActiveReceiptDraft(activeSessionIdRef.current, activeDraftIdRef.current, sessionId, draftId)) return;
    const lineIds = draft.lines
      .filter((line) => isPendingReceiptLine(line) && receiptLineApprovalState(draft, line) === "ready")
      .map((line) => line.id);
    if (lineIds.length === 0) return;
    await withBusy(async () => {
      const op = confirmationOperationId;
      const prior = await outboxOperation(db, access, op);
      if (prior?.state === "failed") {
        throw new Error("This confirmation needs recovery before it can be tried again.");
      }
      const queued = await enqueueOperation(db, access, {
        operationId: op,
        kind: "confirm_purchase",
        payload: {
          sessionId,
          draftId,
          reviewRevision: draft.reviewRevision,
          productMatchRevision: draft.productMatchRevision,
          lineIds,
        },
      });
      await refreshLocal(db);
      let dispatched: ReplayDispatchResult | null;
      try {
        dispatched = await replayThroughOperation(db, queued.operation_id);
      } finally {
        await refreshLocal(db);
      }
      if (!dispatched) {
        const remaining = await outboxOperation(db, access, op);
        if (isActiveReceiptDraft(activeSessionIdRef.current, activeDraftIdRef.current, sessionId, draftId)) {
          if (remaining?.state === "failed") {
            setMessage("Receipt confirmation needs review before it can be tried again.");
          } else {
            setMessage("Receipt confirmation is queued behind earlier household changes.");
          }
        }
        return;
      }
      const result = dispatched.result as ConfirmDraftResult;
      setPantry(result.pantry);

      if (result.confirmation.fullyConfirmed === false) {
        const [nextSession, nextDraft] = await Promise.all([
          receiptSession(db, access, sessionId),
          fetchDraft(draftId),
        ]);
        if (
          nextSession
          && isActiveReceiptDraft(activeSessionIdRef.current, activeDraftIdRef.current, sessionId, draftId)
        ) {
          setActiveSession(nextSession);
          setActiveDraft(nextDraft);
          setMessage(
            `Saved ${result.confirmation.confirmedLineIds?.length ?? lineIds.length} lines · ${result.confirmation.remainingLineCount ?? 0} remaining`,
          );
        }
        await refreshLocal(db);
        await refreshRemote(db);
        return;
      }

      await refreshLocal(db);
      await refreshRemote(db);
    });
  }

  async function decideDuplicate(action: "same_purchase" | "distinct_purchase") {
    if (!db || !draft || !session) return;
    const sessionId = session.id;
    const draftId = draft.id;
    await withBusy(async () => {
      const updated = await queueReceiptReviewEdit(db, "receipt_duplicate_review", {
        draftId,
        action,
        reviewRevision: draft.reviewRevision,
      });
      if (!updated || !isActiveReceiptDraft(activeSessionIdRef.current, activeDraftIdRef.current, sessionId, draftId)) return;
      updateActiveDraft(updated);
      setMessage(action === "same_purchase" ? "Marked as the same purchase" : "Marked as a different purchase");
    });
  }

  async function applyStockAction(item: PantryItem, kind: "consume" | "discard", amount: number) {
    if (!db) return;
    await withBusy(async () => {
      const op = operationId(kind);
      const payload = {
        lotId: item.lotId,
        kind,
        expectedRemaining: item.remaining,
        quantity: amount,
        unit: item.unit,
      };
      await enqueueOperation(db, access, { operationId: op, kind, payload });
      await refreshLocal(db);
      await replayQueuedOperations(db);
      await refreshLocal(db);
      const remaining = await outboxOperation(db, access, op);
      if (remaining) {
        await refreshAfterFailedOperation(db, remaining);
        setMessage(
          remaining.state === "failed"
            ? `${item.displayName} change needs review`
            : `${item.displayName} change queued for retry`,
        );
        return;
      }
      setMessage(kind === "discard" ? `Discarded ${item.displayName}` : `Used ${item.displayName}`);
      await refreshRemote(db);
    });
  }

  async function applyStockCorrection(item: PantryItem, correctedRemaining: number) {
    if (!db) return;
    await withBusy(async () => {
      const op = operationId("correction");
      const payload = {
        lotId: item.lotId,
        expectedRemaining: item.remaining,
        correctedRemaining,
        unit: item.unit,
      };
      await enqueueOperation(db, access, { operationId: op, kind: "correction", payload });
      await refreshLocal(db);
      await replayQueuedOperations(db);
      await refreshLocal(db);
      const remaining = await outboxOperation(db, access, op);
      if (remaining) {
        await refreshAfterFailedOperation(db, remaining);
        setMessage(
          remaining.state === "failed"
            ? `${item.displayName} correction needs review`
            : `${item.displayName} correction queued for retry`,
        );
        return;
      }
      setCorrectionInputs((current) => {
        const next = { ...current };
        delete next[item.lotId];
        return next;
      });
      setMessage(`Corrected ${item.displayName} to ${quantity(correctedRemaining, item.unit)}`);
      await refreshRemote(db);
    });
  }

  async function markLotOpened(item: PantryItem) {
    if (!db || item.openedAt) return;
    await withBusy(async () => {
      const op = operationId("open-lot");
      await enqueueOperation(db, access, { operationId: op, kind: "open_lot", payload: { lotId: item.lotId } });
      await refreshLocal(db);
      await replayQueuedOperations(db);
      await refreshLocal(db);
      const remaining = await outboxOperation(db, access, op);
      if (remaining) {
        await refreshAfterFailedOperation(db, remaining);
        setMessage(
          remaining.state === "failed"
            ? `${item.displayName} open state needs review`
            : `${item.displayName} open state queued for retry`,
        );
        return;
      }
      setMessage(`Opened ${item.displayName}`);
      await refreshRemote(db);
    });
  }

  async function savePrintedExpiry(item: PantryItem, date: string) {
    if (!db || item.printedExpiry || !isCalendarDate(date)) return;
    await withBusy(async () => {
      const op = operationId("printed-expiry");
      await enqueueOperation(db, access, {
        operationId: op,
        kind: "printed_expiry",
        payload: { lotId: item.lotId, date, source: "manual_entry" },
      });
      await refreshLocal(db);
      await replayQueuedOperations(db);
      await refreshLocal(db);
      const remaining = await outboxOperation(db, access, op);
      if (remaining) {
        await refreshAfterFailedOperation(db, remaining);
        setMessage(
          remaining.state === "failed"
            ? `${item.displayName} printed expiry needs review`
            : `${item.displayName} printed expiry queued for retry`,
        );
        return;
      }
      setExpiryInputs((current) => {
        const next = { ...current };
        delete next[item.lotId];
        return next;
      });
      setMessage(`Saved printed expiry for ${item.displayName}`);
      await refreshRemote(db);
    });
  }

  async function assessLotFreshness(
    item: PantryItem,
    assessment: NonNullable<PantryItem["freshnessAssessment"]>["assessment"],
  ) {
    if (!db) return;
    await withBusy(async () => {
      const op = operationId("freshness");
      await enqueueOperation(db, access, {
        operationId: op,
        kind: "freshness_assessment",
        payload: { lotId: item.lotId, assessment },
      });
      await refreshLocal(db);
      await replayQueuedOperations(db);
      await refreshLocal(db);
      const remaining = await outboxOperation(db, access, op);
      if (remaining) {
        await refreshAfterFailedOperation(db, remaining);
        setMessage(
          remaining.state === "failed"
            ? `${item.displayName} freshness assessment needs review`
            : `${item.displayName} freshness assessment queued for retry`,
        );
        return;
      }
      setMessage(`${item.displayName} marked ${freshnessLabel(assessment).toLowerCase()}`);
      await refreshRemote(db);
    });
  }

  async function startStocktake() {
    if (!db) return;
    await withBusy(async () => {
      const unresolved = await unresolvedOutbox(db, access);
      const existingCreate = unresolved.find((row) => row.kind === "stocktake_create");
      if (existingCreate?.state === "failed") {
        setMessage("Stocktake start needs recovery before it can be tried again.");
        return;
      }
      const sessionId = operationId("stocktake");
      const queued = existingCreate ?? await enqueueOperation(db, access, {
        operationId: operationId("stocktake-create"),
        kind: "stocktake_create",
        payload: { sessionId },
      });
      await refreshLocal(db);
      let dispatched: ReplayDispatchResult | null;
      try {
        dispatched = await replayThroughOperation(db, queued.operation_id);
      } finally {
        await refreshLocal(db);
      }
      if (!dispatched) {
        const remaining = await outboxOperation(db, access, queued.operation_id);
        if (remaining?.state === "failed") {
          try {
            await replaceCachedStocktake(db, access, await fetchOpenStocktake());
          } catch {
            // The failed outbox row remains the durable recovery signal if refresh also fails.
          }
          await refreshLocal(db);
          setMessage("Stocktake start needs review before it can be tried again.");
        } else {
          setMessage("Stocktake start queued and will retry automatically when household changes can sync.");
        }
        return;
      }
      if (dispatched.kind !== "stocktake_create") throw new Error("Unexpected stocktake start replay result");
      const next = dispatched.result as Awaited<ReturnType<typeof createStocktake>>;
      setStocktake(next);
      setStocktakeInput("");
      setScreen("stocktake");
      setMessage(next.id === dispatched.payload.sessionId ? "Stocktake started" : "Open stocktake resumed");
    });
  }

  async function reviewStocktakeItem(item: StocktakeItem, action: "count" | "skip") {
    if (!db || !stocktake) return;
    const parsedCount = stocktakeInput.trim() === ""
      ? Number.NaN
      : Number(stocktakeInput.trim().replace(",", "."));
    if (action === "count" && (!Number.isFinite(parsedCount) || parsedCount < 0)) {
      setError("Enter a valid quantity of zero or more.");
      return;
    }
    await withBusy(async () => {
      const op = operationId("stocktake-item");
      await enqueueOperation(db, access, {
        operationId: op,
        kind: "stocktake_item_update",
        payload: {
          sessionId: stocktake.id,
          itemId: item.id,
          action,
          ...(action === "count" ? { countedRemaining: parsedCount } : {}),
          expectedState: item.state,
          ...(item.state === "counted" ? { expectedCountedRemaining: item.countedRemaining } : {}),
        },
      });
      setStocktakeInput("");
      await refreshLocal(db);
      const dispatched = await replayThroughOperation(db, op);
      const remaining = await outboxOperation(db, access, op);
      if (remaining?.state === "failed") {
        await refreshAfterFailedOperation(db, remaining);
        await refreshLocal(db);
        throw new Error(remaining.last_error ?? `${item.displayName} stocktake update was rejected and needs recovery.`);
      }
      await refreshLocal(db);
      if (!dispatched || dispatched.kind !== "stocktake_item_update") {
        setMessage(`${item.displayName} stocktake update queued for retry`);
      }
    });
  }

  async function cancelActiveStocktake() {
    if (!db || !stocktake) return;
    await withBusy(async () => {
      const op = `stocktake-cancel:${stocktake.id}`;
      await enqueueOperation(db, access, {
        operationId: op,
        kind: "stocktake_cancel",
        payload: { sessionId: stocktake.id },
      });
      setStocktakeInput("");
      setScreen("kitchen");
      await refreshLocal(db);
      const dispatched = await replayThroughOperation(db, op);
      const remaining = await outboxOperation(db, access, op);
      if (remaining?.state === "failed") {
        await refreshAfterFailedOperation(db, remaining);
        await refreshLocal(db);
        throw new Error(remaining.last_error ?? "Stocktake cancellation was rejected and needs recovery.");
      }
      await refreshLocal(db);
      setMessage(
        dispatched?.kind === "stocktake_cancel"
          ? "Stocktake cancelled. Pantry was unchanged."
          : "Stocktake cancellation queued and will retry automatically when earlier household changes can sync.",
      );
    });
  }

  async function applyActiveStocktake() {
    if (!db || !stocktake) return;
    await withBusy(async () => {
      const op = `stocktake-apply:${stocktake.id}`;
      await enqueueOperation(db, access, {
        operationId: op,
        kind: "stocktake_apply",
        payload: { sessionId: stocktake.id },
      });
      await refreshLocal(db);
      const dispatched = await replayThroughOperation(db, op);
      const remaining = await outboxOperation(db, access, op);
      if (remaining?.state === "failed") {
        await refreshAfterFailedOperation(db, remaining);
        await refreshLocal(db);
        if (remaining.last_error?.includes("snapshot is stale")) {
          throw new Error("Stock changed since this stocktake began. Cancel this stocktake and start a new one before applying changes.");
        }
        throw new Error(remaining.last_error ?? "Stocktake apply was rejected and needs recovery.");
      }

      await refreshLocal(db);
      if (!dispatched || dispatched.kind !== "stocktake_apply") {
        setScreen("kitchen");
        setMessage("Stocktake apply is queued and will retry automatically when household changes can sync.");
        return;
      }

      const applied = dispatched.result as Awaited<ReturnType<typeof applyStocktake>>;
      setStocktakeInput("");
      setScreen("kitchen");
      setMessage(
        applied.result.corrections.length === 0
          ? "Stocktake applied. No quantity changes were needed."
          : `Stocktake applied with ${applied.result.corrections.length} correction${applied.result.corrections.length === 1 ? "" : "s"}.`,
      );
      try {
        await refreshRemote(db);
      } catch {
        // The committed stocktake and pantry cache are already durable locally.
      }
    });
  }

  async function undoLast() {
    if (!db || !undoableMovement) return;
    await withBusy(async () => {
      const op = operationId("undo");
      await enqueueOperation(db, access, {
        operationId: op,
        kind: "undo_movement",
        payload: { movementId: undoableMovement.id },
      });
      await refreshLocal(db);
      await replayQueuedOperations(db);
      await refreshLocal(db);
      const remaining = await outboxOperation(db, access, op);
      if (remaining) {
        await refreshAfterFailedOperation(db, remaining);
        setMessage(
          remaining.state === "failed"
            ? `Undo for ${undoableMovement.displayName} needs review`
            : `Undo for ${undoableMovement.displayName} queued for retry`,
        );
        return;
      }
      setMessage(`Undid ${undoableMovement.kind} for ${undoableMovement.displayName}`);
      await refreshRemote(db);
    });
  }

  async function retryQueuedChanges() {
    if (!db) return;
    await withBusy(async () => {
      const replay = await replayQueuedOperations(db);
      await refreshLocal(db);
      const unresolved = await unresolvedOutbox(db, access);
      const failed = unresolved.filter((item) => item.state === "failed").length;
      try {
        await refreshRemote(db);
      } catch {
        // The queued operation state already records retry failures.
      }
      setMessage(
        failed === 0
          ? `Recovered ${replay.succeeded} queued change${replay.succeeded === 1 ? "" : "s"}`
          : `Recovered ${replay.succeeded} · ${failed} failed change${failed === 1 ? "" : "s"} still need review`,
      );
    });
  }

  async function discardFailedQueuedChange(row: OutboxRow) {
    if (!db || row.kind === "confirm_purchase") return;
    await withBusy(async () => {
      await refreshHouseholdPantry(db);
      await discardFailedOperation(db, access, row.operation_id);
      const replay = await replayQueuedOperations(db);
      await refreshLocal(db);
      try {
        await refreshRemote(db);
      } catch {
        // Authoritative pantry refresh completed before the failed local intent was removed.
      }
      setMessage(
        replay.succeeded > 0
          ? `Discarded failed ${queuedChangeLabel(row.kind)} · recovered ${replay.succeeded} queued change${replay.succeeded === 1 ? "" : "s"}`
          : `Discarded failed ${queuedChangeLabel(row.kind)}`,
      );
    });
  }

  async function syncHouseholdNow() {
    if (!db) return;
    await withBusy(async () => {
      await synchronizeHouseholdState(db);
      const queued = await unresolvedOutbox(db, access);
      const failed = queued.filter((item) => item.state === "failed").length;
      const stillPending = queued.filter((item) => item.state === "pending").length;
      setMessage(
        failed > 0
          ? `Household refreshed · ${failed} failed change${failed === 1 ? "" : "s"} still need review`
          : stillPending > 0
            ? `Household refreshed · ${stillPending} change${stillPending === 1 ? "" : "s"} still queued`
            : "Household data synced",
      );
    });
  }

  async function recoverReceiptConfirmation() {
    if (!db || !session?.server_draft_id) return;
    const sessionId = session.id;
    const draftId = session.server_draft_id;
    await withBusy(async () => {
      await recoverFailedReceiptConfirmation(db, access, sessionId);
      await refreshLocal(db);
      if (!isActiveReceiptDraft(activeSessionIdRef.current, activeDraftIdRef.current, sessionId, draftId)) return;
      const latestDraft = await fetchDraft(draftId);
      if (!isCurrentReceiptDraft(sessionId, draftId)) return;
      updateActiveDraft(latestDraft);
      setMessage("Receipt refreshed. Review the current lines, then confirm again.");
    });
  }

  if (screen === "stocktake" && stocktake) {
    const unseenItems = stocktake.items.filter((item) => item.state === "unseen");
    const countedItems = stocktake.items.filter((item) => item.state === "counted");
    const skippedItems = stocktake.items.filter((item) => item.state === "skipped");
    const corrections = countedItems.filter((item) => item.countedRemaining !== item.expectedRemaining);
    const unchanged = countedItems.filter((item) => item.countedRemaining === item.expectedRemaining);
    const currentItem = unseenItems[0];
    const parsedCount = stocktakeInput.trim() === ""
      ? Number.NaN
      : Number(stocktakeInput.trim().replace(",", "."));
    const countIsValid = Number.isFinite(parsedCount) && parsedCount >= 0;
    const reviewedCount = countedItems.length + skippedItems.length;

    return (
      <View style={styles.screen}>
        <StatusBar style="dark" />
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.headerRow}>
            <View>
              <Text accessibilityRole="header" style={styles.title}>Stocktake</Text>
              <Text style={styles.subtitle}>{reviewedCount} of {stocktake.items.length} reviewed</Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Back to Kitchen" onPress={() => setScreen("kitchen")}>
              <Text style={styles.link}>Kitchen</Text>
            </Pressable>
          </View>

          {currentItem ? (
            <>
              <Text style={styles.sectionTitle}>Check next item</Text>
              <View style={styles.card}>
                <Text style={styles.itemName}>{currentItem.displayName}</Text>
                <Text style={styles.note}>Expected · {quantity(currentItem.expectedRemaining, currentItem.unit)}</Text>
                {currentItem.location ? <Text style={styles.note}>Location · {currentItem.location}</Text> : null}
                <View style={styles.correctionRow}>
                  <Text style={styles.note}>Actual</Text>
                  <TextInput
                    autoFocus
                    accessibilityLabel={`Actual remaining quantity for ${currentItem.displayName}`}
                    keyboardType="decimal-pad"
                    value={stocktakeInput}
                    onChangeText={setStocktakeInput}
                    style={styles.correctionInput}
                    editable={!busy}
                  />
                  <Text style={styles.note}>{currentItem.unit === "piece" ? "×" : currentItem.unit}</Text>
                </View>
                <Button
                  label="Save count"
                  disabled={busy || !countIsValid}
                  onPress={() => reviewStocktakeItem(currentItem, "count")}
                />
                <Button
                  label="Skip this item"
                  secondary
                  disabled={busy}
                  onPress={() => reviewStocktakeItem(currentItem, "skip")}
                />
                <Text style={styles.note}>Skipped items stay unchanged. They are never treated as zero.</Text>
              </View>
            </>
          ) : (
            <>
              <View style={styles.noticeCard}>
                <Text style={styles.strong}>Review complete</Text>
                <Text style={styles.note}>{countedItems.length} counted · {skippedItems.length} skipped</Text>
              </View>

              <Text style={styles.sectionTitle}>Corrections</Text>
              {corrections.length === 0 ? <Text style={styles.empty}>No quantity corrections.</Text> : null}
              {corrections.map((item) => (
                <View style={styles.card} key={item.id}>
                  <Text style={styles.strong}>{item.displayName}</Text>
                  <Text>{quantity(item.expectedRemaining, item.unit)} → {quantity(item.countedRemaining ?? item.expectedRemaining, item.unit)}</Text>
                </View>
              ))}

              <Text style={styles.sectionTitle}>Unchanged counts</Text>
              {unchanged.length === 0 ? <Text style={styles.empty}>No unchanged counted items.</Text> : null}
              {unchanged.map((item) => (
                <View style={styles.card} key={item.id}>
                  <Text style={styles.strong}>{item.displayName}</Text>
                  <Text>{quantity(item.expectedRemaining, item.unit)}</Text>
                </View>
              ))}

              <Text style={styles.sectionTitle}>Skipped</Text>
              {skippedItems.length === 0 ? <Text style={styles.empty}>No skipped items.</Text> : null}
              {skippedItems.map((item) => (
                <View style={styles.card} key={item.id}>
                  <Text style={styles.strong}>{item.displayName}</Text>
                  <Text style={styles.note}>Left unchanged at {quantity(item.expectedRemaining, item.unit)}</Text>
                </View>
              ))}

              <Button label={`Apply ${corrections.length} correction${corrections.length === 1 ? "" : "s"}`} disabled={busy} onPress={applyActiveStocktake} />
            </>
          )}

          {message ? <Text style={styles.success}>{message}</Text> : null}
          {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
          <Button label="Cancel stocktake" secondary disabled={busy} onPress={cancelActiveStocktake} />
        </ScrollView>
      </View>
    );
  }

  if (screen === "product" && productDetail) {
    return (
      <View style={styles.screen}>
        <StatusBar style="dark" />
        <ScrollView contentContainerStyle={styles.content}>
          <Text accessibilityRole="header" style={styles.title}>Product details</Text>
          <View style={styles.card}>
            <Text style={styles.strong}>{productDetail.product.displayName}</Text>
            <Text style={styles.note}>{productDetail.product.kind === "generic" ? "Generic food" : "Packaged product"}</Text>
            <Text style={styles.note}>GTIN · {productDetail.product.barcode ?? "No verified barcode"}</Text>
            {productDetail.product.kind === "packaged" ? (
              <Button
                label={busy ? "Refreshing prices…" : "Refresh public prices"}
                secondary
                disabled={busy || !productDetail.product.barcode}
                onPress={refreshProductPrices}
              />
            ) : (
              <View style={styles.productPicker}>
                <Text style={styles.sectionTitle}>USDA FoodData Central</Text>
                <TextInput
                  accessibilityLabel="Search USDA generic foods"
                  placeholder="Search a generic food"
                  value={usdaQuery}
                  onChangeText={setUsdaQuery}
                  style={styles.productSearch}
                />
                <Button label="Search USDA foods" secondary disabled={busy} onPress={searchGenericFood} />
                {usdaCandidates.map((candidate) => (
                  <View style={styles.identityCard} key={candidate.fdcId}>
                    <Text style={styles.strong}>{candidate.description}</Text>
                    <Text style={styles.note}>{candidate.dataType}{candidate.foodCategory ? ` · ${candidate.foodCategory}` : ""}</Text>
                    <Button
                      label="Use this food and save nutrients"
                      disabled={busy}
                      onPress={() => selectGenericFood(candidate)}
                    />
                  </View>
                ))}
              </View>
            )}
          </View>

          <Text style={styles.sectionTitle}>Public price observations</Text>
          {productDetail.publicPrices.map((price) => (
            <View style={styles.card} key={price.id}>
              <Text style={styles.strong}>{price.price.toFixed(2)} {price.currency}</Text>
              <Text style={styles.note}>{price.storeName ?? "Store not supplied"} · {price.date ?? "Date unknown"}</Text>
              <Text style={styles.note}>{price.pricePer ?? "Price basis not supplied"} · {price.provider} · record {price.providerRecordId}</Text>
            </View>
          ))}
          {productDetail.publicPrices.length === 0 ? <Text style={styles.empty}>No public price observations saved.</Text> : null}

          <Text style={styles.sectionTitle}>Field provenance</Text>
          {productDetail.fields.map((field) => (
            <View style={styles.card} key={`${field.fieldName}:${field.provider}:${field.providerRecordId ?? ""}`}>
              <Text style={styles.strong}>{field.fieldName.replace(/_/g, " ")}</Text>
              <Text selectable style={styles.fieldValue}>{formatProductValue(field.value)}</Text>
              <Text style={styles.note}>
                {field.provider} · record {field.providerRecordId ?? "not supplied"} · {new Date(field.fetchedAt).toLocaleDateString("de-DE")}
                {field.userOverride ? " · user override" : ""}
              </Text>
            </View>
          ))}
          {productDetail.fields.length === 0 ? <Text style={styles.empty}>No external product fields have been saved yet.</Text> : null}
          {message ? <Text style={styles.success}>{message}</Text> : null}
          {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
          <Button label="Back" secondary disabled={busy} onPress={() => setScreen(productReturnScreen)} />
        </ScrollView>
      </View>
    );
  }

  if (screen === "review" && draft && session) {
    const pendingLines = draft.lines.filter(isPendingReceiptLine);
    const confirmedLines = draft.lines.filter((line) => !isPendingReceiptLine(line));
    const approvalStates = new Map(pendingLines.map((line) => [line.id, receiptLineApprovalState(draft, line)]));
    const needsReview = pendingLines.filter((line) => approvalStates.get(line.id) === "requires_review");
    const unresolvedEvidence = pendingLines.filter((line) => approvalStates.get(line.id) === "unresolved_evidence");
    const readyForConfirmation = pendingLines.filter((line) => approvalStates.get(line.id) === "ready");
    const pendingStockLines = pendingLines.filter((line) => line.role === "stock");
    const unresolvedProductCount = pendingStockLines.filter((line) => isUnresolvedProductId(line.productId)).length;
    const integrityChecks = evaluateReceiptIntegrity(draft);
    const itemSumCheck = integrityChecks.find((check) => check.rule === "item_sum");
    const computedMinor = typeof itemSumCheck?.evidence?.computedMinor === "number"
      ? itemSumCheck.evidence.computedMinor
      : null;
    const duplicateState = draft.duplicateReview?.state ?? "clear";
    const duplicateBlocksConfirmation = duplicateState === "needs_review" || duplicateState === "same_purchase";
    return (
      <View style={styles.screen}>
        <StatusBar style="dark" />
        <ScrollView contentContainerStyle={styles.content}>
          <Text accessibilityRole="header" style={styles.title}>Review receipt</Text>
          <Text style={styles.subtitle}>{draft.storeName} · {euro(draft.printedTotal.minor)}</Text>
          <Image source={{ uri: session.source_uri }} style={styles.receiptImage} resizeMode="contain" />
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>Receipt integrity</Text>
            <Text style={itemSumCheck?.state === "pass" ? styles.strong : styles.warningText}>
              {itemSumCheck?.state === "pass"
                ? "Reconciled"
                : itemSumCheck?.state === "fail"
                  ? "Discrepancy"
                  : "Insufficient evidence"}
            </Text>
            <Text style={styles.note}>{itemSumCheck?.message ?? "Receipt total evidence is unavailable."}</Text>
            {computedMinor !== null ? (
              <View style={styles.summaryRow}>
                <Text style={styles.label}>Verified line sum</Text>
                <Text style={styles.strong}>{euro(computedMinor)}</Text>
              </View>
            ) : null}
            <View style={styles.summaryRow}>
              <Text style={styles.label}>Printed total</Text>
              <Text style={styles.strong}>{euro(draft.printedTotal.minor)}</Text>
            </View>
          </View>
          {duplicateState !== "clear" ? (
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>Possible duplicate purchase</Text>
              <Text style={styles.warningText}>
                {duplicateState === "needs_review"
                  ? `This receipt looks like ${draft.duplicateReview?.matchedDraftId ?? "an earlier receipt"}. Confirm whether it is the same purchase.`
                  : duplicateState === "same_purchase"
                    ? "Marked as the same purchase. Purchase confirmation is blocked to prevent duplicate stock."
                    : "Marked as a different purchase. You can continue reviewing and confirm it normally."}
              </Text>
              {duplicateState === "needs_review" ? (
                <>
                  <Button label="Same purchase" secondary disabled={busy} onPress={() => decideDuplicate("same_purchase")} />
                  <Button label="Different purchase" disabled={busy} onPress={() => decideDuplicate("distinct_purchase")} />
                </>
              ) : null}
            </View>
          ) : null}
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>Product matching</Text>
            <Text style={styles.note}>Confirmed matches from this retailer are applied automatically. Save new labels or link them to an existing product. Changes are learned after purchase confirmation.</Text>
            <Button
              label={showProductMatching ? "Hide product matching" : `Review product matches · ${unresolvedProductCount} new`}
              secondary
              onPress={() => setShowProductMatching((shown) => !shown)}
            />
            {showProductMatching ? (
              <ProductIdentitySection
                lines={pendingStockLines}
                products={productOptions}
                matchingLineId={matchingLineId}
                search={productSearch}
                disabled={busy}
                onSearch={setProductSearch}
                onToggleMatch={(line) => {
                  setMatchingLineId((current) => current === line.id ? null : line.id);
                  setProductSearch("");
                }}
                onCreate={rememberProductIdentity}
                onCreateGeneric={rememberGenericProductIdentity}
                onMatch={matchProductIdentity}
                onReject={rejectProductIdentity}
                onBarcodeLookup={lookupProductBarcode}
                onSearchExternal={searchExternalProducts}
                onChooseExternal={chooseExternalProduct}
                onOpenProductDetail={(productId) => openProductDetail(productId, "review")}
              />
            ) : null}
            {productDetail ? (
              <ProductDetailPreview
                detail={productDetail}
                onOpen={() => openProductDetail(productDetail.product.id, "review")}
              />
            ) : null}
          </View>
          {(unresolvedProductCount > 0 || recoveryPhotos.length > 0 || recoveryUpload) ? (
            <RecoveryEvidenceSection
              draftId={draft.id}
              photos={recoveryPhotos}
              pendingUpload={recoveryUpload}
              lines={draft.lines.filter((line) => line.role === "stock")}
              unresolvedLines={pendingStockLines.filter((line) => isUnresolvedProductId(line.productId))}
              products={productOptions}
              disabled={busy}
              onChoosePhoto={chooseRecoveryPhoto}
              onTakePhoto={takeRecoveryPhoto}
              onRetryUpload={() => recoveryUpload ? submitRecoveryUpload(recoveryUpload) : Promise.resolve(false)}
              onRefresh={refreshRecoveryEvidence}
              onAssign={assignRecoveryEvidence}
              onReject={rejectRecoveryEvidence}
            />
          ) : null}
          <ReviewSection title="Needs review" lines={needsReview} onSaveAmount={saveReviewedAmount} disabled={busy} />
          <ReviewSection title="Ready to approve" lines={readyForConfirmation} />
          <ReviewSection title="Pending · unresolved evidence" lines={unresolvedEvidence} />
          <ReviewSection title="Confirmed" lines={confirmedLines} />
          {confirmationNeedsRecovery ? (
            <>
              <Text accessibilityRole="alert" style={styles.error}>The previous confirmation conflicted with current server state and needs review.</Text>
              <Button label="Refresh receipt for recovery" secondary onPress={recoverReceiptConfirmation} disabled={busy} />
            </>
          ) : null}
          <Button
            label={duplicateBlocksConfirmation
              ? duplicateState === "same_purchase" ? "Same purchase · confirmation blocked" : "Resolve duplicate review first"
              : busy ? "Saving purchase…"
                : readyForConfirmation.length > 0
                  ? `Confirm ${readyForConfirmation.length} ready line${readyForConfirmation.length === 1 ? "" : "s"}`
                  : unresolvedEvidence.length > 0
                    ? "Resolve remaining evidence"
                    : "Review remaining lines"}
            onPress={confirmPurchase}
            disabled={busy || readyForConfirmation.length === 0 || duplicateBlocksConfirmation || confirmationNeedsRecovery}
          />
          <Button label="Back to Kitchen" secondary onPress={() => setScreen("kitchen")} />
          {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
        </ScrollView>
      </View>
    );
  }

  if (screen === "intake") {
    return (
      <View style={styles.screen}>
        <StatusBar style="dark" />
        <ScrollView contentContainerStyle={styles.content}>
          <Text accessibilityRole="header" style={styles.title}>Add purchase</Text>
          {session ? (
            <>
              <Image source={{ uri: session.source_uri }} style={styles.receiptImage} resizeMode="contain" />
              <Text style={styles.subtitle}>{session.source_name}</Text>
              <Text style={styles.note}>Local receipt OCR with explicit review before purchase confirmation</Text>
              <Button label={busy ? "Analyzing receipt…" : "Analyze receipt"} onPress={analyzeReceipt} disabled={busy} />
            </>
          ) : (
            <>
              <Button label="Take receipt photo" onPress={takeReceipt} disabled={busy || !db} />
              <Button label="Choose receipt image" secondary onPress={chooseReceipt} disabled={busy || !db} />
            </>
          )}
          <Button label="Take another receipt photo" secondary onPress={takeReceipt} disabled={busy || !db} />
          <Button label="Choose another receipt image" secondary onPress={chooseReceipt} disabled={busy || !db} />
          <Button label="Back to Kitchen" secondary onPress={() => setScreen("kitchen")} />
          {message ? <Text style={styles.success}>{message}</Text> : null}
          {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
        </ScrollView>
      </View>
    );
  }

  if (screen === "history") {
    return (
      <View style={styles.screen}>
        <StatusBar style="dark" />
        <ScrollView contentContainerStyle={styles.content}>
          <Text accessibilityRole="header" style={styles.title}>History</Text>
          {matchingMetrics ? (
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>Matching quality</Text>
              <View style={styles.metricRow}>
                <Text style={styles.note}>History-eligible lines</Text>
                <Text style={styles.strong}>{matchingMetrics.repeatAliasEligible}</Text>
              </View>
              <View style={styles.metricRow}>
                <Text style={styles.note}>History preselection hit rate</Text>
                <Text style={styles.strong}>
                  {matchingMetrics.repeatAliasHitRate === null ? "Not measured" : `${Math.round(matchingMetrics.repeatAliasHitRate * 100)}% (${matchingMetrics.repeatAliasHits}/${matchingMetrics.repeatAliasEligible})`}
                </Text>
              </View>
              <View style={styles.metricRow}>
                <Text style={styles.note}>False preselection</Text>
                <Text style={styles.strong}>
                  {matchingMetrics.falsePreselectionRate === null
                    ? `Not measured (${matchingMetrics.automaticPreselections} automatic matches)`
                    : `${Math.round(matchingMetrics.falsePreselectionRate * 100)}% (${matchingMetrics.wrongPreselections}/${matchingMetrics.automaticPreselections})`}
                </Text>
              </View>
              <View style={styles.metricRow}>
                <Text style={styles.note}>Corrections · barcode scans · online searches</Text>
                <Text style={styles.strong}>{matchingMetrics.corrections} · {matchingMetrics.barcodeScans} · {matchingMetrics.externalSearches}</Text>
              </View>
              <View style={styles.metricRow}>
                <Text style={styles.note}>Completed reviews · average review time</Text>
                <Text style={styles.strong}>
                  {matchingMetrics.completedReviews} · {matchingMetrics.averageReviewDurationMs === null ? "—" : `${Math.round(matchingMetrics.averageReviewDurationMs / 1000)} s`}
                </Text>
              </View>
              <Text style={styles.note}>False preselection counts only rejected automatic retailer/history matches. A zero-denominator result is not a passed gate.</Text>
            </View>
          ) : null}
          <Text style={styles.sectionTitle}>Purchases</Text>
          {purchases.map((purchase) => (
            <View style={styles.card} key={purchase.id}>
              <Text style={styles.strong}>{purchase.storeName}</Text>
              <Text>{euro(purchase.printedTotalMinor)} · {purchase.lineCount} lines</Text>
            </View>
          ))}
          <Text style={styles.sectionTitle}>Paid prices</Text>
          {prices.map((price) => (
            <View style={styles.card} key={price.id}>
              <View style={styles.itemHeader}>
                <View style={styles.itemText}>
                  <Text style={styles.strong}>{price.displayName}</Text>
                  <Text style={styles.note}>{price.storeName} · {price.rawText}</Text>
                </View>
                <Text style={styles.quantity}>{euro(price.paidMinor)}</Text>
              </View>
              <Text style={styles.note}>Basis · {priceBasisLabel(price)}</Text>
            </View>
          ))}
          <Text style={styles.sectionTitle}>Movements</Text>
          {movements.map((movement) => (
            <View style={styles.card} key={movement.id}>
              <Text style={styles.strong}>{movement.kind} · {movement.displayName}</Text>
              <Text>{quantity(movement.quantity, movement.unit)}</Text>
            </View>
          ))}
          <Button label="Back to Kitchen" secondary onPress={() => setScreen("kitchen")} />
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <View>
            <Text accessibilityRole="header" style={styles.title}>Kitchen</Text>
            <Text style={styles.subtitle}>What you have now</Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="History" onPress={() => setScreen("history")}>
            <Text style={styles.link}>History</Text>
          </Pressable>
        </View>

        <Button label="Add purchase" onPress={() => setScreen("intake")} disabled={!db || busy} />
        {!session ? <Button label="Take receipt photo" secondary onPress={takeReceipt} disabled={!db || busy} /> : null}
        {!session ? <Button label="Choose receipt image" secondary onPress={chooseReceipt} disabled={!db || busy} /> : null}

        {session ? (
          <View style={styles.noticeCard}>
            <Text style={styles.strong}>{session.status === "review" ? "Receipt ready to review" : "Receipt image selected"}</Text>
            <Text style={styles.note}>{session.source_name}</Text>
            <Button
              label={session.status === "review" ? "Resume review" : "Continue receipt"}
              onPress={resumeReview}
              disabled={busy}
            />
          </View>
        ) : null}

        {stocktake ? (
          <View style={styles.noticeCard}>
            <Text style={styles.strong}>Stocktake in progress</Text>
            <Text style={styles.note}>
              {stocktake.items.filter((item) => item.state !== "unseen").length} of {stocktake.items.length} reviewed
            </Text>
            <Button label="Resume stocktake" onPress={() => setScreen("stocktake")} disabled={busy} />
          </View>
        ) : (
          <Button label="Start stocktake" secondary onPress={startStocktake} disabled={!db || busy || pantry.length === 0} />
        )}

        {failedOperations[0] ? (
          <View style={styles.noticeCard}>
            <Text style={styles.strong}>A household change needs recovery</Text>
            <Text style={styles.note}>
              {queuedChangeLabel(failedOperations[0].kind)} · {failedOperations[0].last_error ?? "The change was rejected."}
            </Text>
            {failedOperations[0].kind === "confirm_purchase" ? (
              <Button
                label="Review failed receipt confirmation"
                secondary
                onPress={resumeReview}
                disabled={busy || !session?.server_draft_id}
              />
            ) : failedOperations[0].kind === "stocktake_apply" && stocktake ? (
              <Button
                label="Review or cancel stocktake"
                secondary
                onPress={() => setScreen("stocktake")}
                disabled={busy}
              />
            ) : (
              <Button
                label="Discard failed change and continue"
                secondary
                onPress={() => discardFailedQueuedChange(failedOperations[0]!)}
                disabled={busy}
              />
            )}
          </View>
        ) : null}

        {message ? <Text style={styles.success}>{message}</Text> : null}
        {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}

        <Text style={styles.sectionTitle}>Pantry</Text>
        {pantry.length === 0 ? <Text style={styles.empty}>No stock yet. Add a receipt to begin.</Text> : null}
        {pantry.map((item) => {
          const correctionInput = correctionInputs[item.lotId] ?? String(item.remaining);
          const expiryInput = expiryInputs[item.lotId] ?? "";
          const correctedRemaining = correctionInput.trim() === ""
            ? Number.NaN
            : Number(correctionInput.trim().replace(",", "."));
          const correctionIsValid = Number.isFinite(correctedRemaining) && correctedRemaining >= 0;
          const expiryIsValid = isCalendarDate(expiryInput.trim());
          const expiryBasis = item.effectiveExpiry?.basis
            .map((basis) => basis === "printed_expiry" ? "printed date" : "opened shelf life")
            .join(" + ");
          return (
          <View style={styles.card} key={item.lotId}>
            <View style={styles.itemHeader}>
              <View style={styles.itemText}>
                <Text style={styles.itemName}>{item.displayName}</Text>
                <Text style={styles.note}>
                  {item.storeName && item.paidMinor !== undefined
                    ? `${item.storeName} · ${euro(item.paidMinor)}`
                    : "Prepared / non-purchase stock"}
                </Text>
              </View>
              <Text style={styles.quantity}>{quantity(item.remaining, item.unit)}</Text>
            </View>
            {(item.openedAt || item.printedExpiry || item.openedShelfLife || item.effectiveExpiry || item.freshnessAssessment) ? (
              <View style={styles.freshnessInfo}>
                {item.openedAt ? <Text style={styles.note}>Opened · {new Date(item.openedAt).toLocaleDateString("de-DE")}</Text> : null}
                {item.printedExpiry ? (
                  <Text style={styles.note}>
                    Printed expiry · {calendarDateLabel(item.printedExpiry.date)} · {item.printedExpiry.source.replace(/_/g, " ")}
                  </Text>
                ) : null}
                {item.openedShelfLife ? (
                  <Text style={styles.note}>
                    After opening · {item.openedShelfLife.days} days · {item.openedShelfLife.provider}
                  </Text>
                ) : null}
                {item.effectiveExpiry ? (
                  <Text style={styles.strong}>
                    Effective expiry · {calendarDateLabel(item.effectiveExpiry.date)}{expiryBasis ? ` · ${expiryBasis}` : ""}
                  </Text>
                ) : null}
                {item.freshnessAssessment ? (
                  <Text style={styles.note}>
                    Latest check · {freshnessLabel(item.freshnessAssessment.assessment)} · {new Date(item.freshnessAssessment.assessedAt).toLocaleDateString("de-DE")}
                  </Text>
                ) : null}
              </View>
            ) : null}
            <View style={styles.actionRow}>
              <SmallButton
                label={`View product details for ${item.displayName}`}
                text="Details"
                onPress={() => openProductDetail(item.productId, "kitchen")}
              />
              <SmallButton
                label={`Use one third of ${item.displayName}`}
                text="⅓"
                onPress={() => applyStockAction(item, "consume", item.remaining / 3)}
              />
              <SmallButton
                label={`Use all of ${item.displayName}`}
                text="All"
                onPress={() => applyStockAction(item, "consume", item.remaining)}
              />
              <SmallButton
                label={`Discard all of ${item.displayName}`}
                text="Discard"
                onPress={() => applyStockAction(item, "discard", item.remaining)}
              />
            </View>
            {!item.openedAt ? (
              <View style={styles.actionRow}>
                <SmallButton
                  label={`Mark ${item.displayName} as opened`}
                  text="Open package"
                  disabled={busy}
                  onPress={() => markLotOpened(item)}
                />
              </View>
            ) : null}
            {!item.printedExpiry ? (
              <View style={styles.correctionRow}>
                <TextInput
                  accessibilityLabel={`Printed expiry date for ${item.displayName}`}
                  autoCapitalize="none"
                  placeholder="YYYY-MM-DD"
                  value={expiryInput}
                  onChangeText={(value) => setExpiryInputs((current) => ({ ...current, [item.lotId]: value }))}
                  style={styles.expiryInput}
                />
                <SmallButton
                  label={`Save printed expiry date for ${item.displayName}`}
                  text="Save expiry"
                  disabled={busy || !expiryIsValid}
                  onPress={() => savePrintedExpiry(item, expiryInput.trim())}
                />
              </View>
            ) : null}
            <View style={styles.actionRow}>
              <SmallButton
                label={`Mark ${item.displayName} as fresh`}
                text="Fresh"
                disabled={busy}
                onPress={() => assessLotFreshness(item, "fresh")}
              />
              <SmallButton
                label={`Mark ${item.displayName} to use soon`}
                text="Use soon"
                disabled={busy}
                onPress={() => assessLotFreshness(item, "use_soon")}
              />
              <SmallButton
                label={`Mark ${item.displayName} as spoiled`}
                text="Spoiled"
                disabled={busy}
                onPress={() => assessLotFreshness(item, "spoiled")}
              />
            </View>
            <View style={styles.correctionRow}>
              <Text style={styles.note}>Actual</Text>
              <TextInput
                accessibilityLabel={`Actual remaining quantity for ${item.displayName}`}
                keyboardType="decimal-pad"
                value={correctionInput}
                onChangeText={(value) => setCorrectionInputs((current) => ({ ...current, [item.lotId]: value }))}
                style={styles.correctionInput}
              />
              <Text style={styles.note}>{item.unit === "piece" ? "×" : item.unit}</Text>
              <SmallButton
                label={`Set actual remaining quantity for ${item.displayName}`}
                text="Set"
                disabled={busy || !correctionIsValid || correctedRemaining === item.remaining}
                onPress={() => applyStockCorrection(item, correctedRemaining)}
              />
            </View>
          </View>
          );
        })}

        {undoableMovement ? <Button label="Undo last action" secondary onPress={undoLast} disabled={busy} /> : null}
        {pending > 0 ? (
          <Button
            label={`Retry queued changes · ${pending}`}
            secondary
            onPress={retryQueuedChanges}
            disabled={busy}
          />
        ) : null}
        <Button
          label={busy ? "Syncing household…" : "Sync household"}
          secondary
          onPress={syncHouseholdNow}
          disabled={busy}
        />
        <Text testID="runtime-status" style={styles.runtime}>
          SQLite v{schema} · {pending} queued{failedQueued > 0 ? ` · ${failedQueued} failed · review required` : ""}
        </Text>
      </ScrollView>
    </View>
  );
}

function ReviewSection(props: {
  title: string;
  lines: ReceiptLineCandidate[];
  onSaveAmount?: (line: ReceiptLineCandidate, paidMinor: number) => Promise<void>;
  disabled?: boolean;
}) {
  if (props.lines.length === 0) return null;
  return (
    <View>
      <Text style={styles.sectionTitle}>{props.title}</Text>
      {props.lines.map((line) => (
        props.onSaveAmount
          ? <EditableReviewLine key={line.id} line={line} onSave={props.onSaveAmount} disabled={props.disabled} />
          : (
            <View style={styles.reviewLine} key={line.id}>
              <View style={styles.itemText}>
                <Text style={styles.strong}>{line.rawText}</Text>
                <Text style={styles.note}>{line.role}{line.productId?.includes("unknown") ? " · generic" : ""}</Text>
              </View>
              <Text>{euro(line.paidAmount.minor)}</Text>
            </View>
          )
      ))}
    </View>
  );
}

function ProductDetailPreview(props: { detail: ProductDetail; onOpen: () => void }) {
  const previewFields = props.detail.fields.filter((field) =>
    ["brand", "quantity_text", "ingredients", "allergens"].includes(field.fieldName),
  ).slice(0, 3);

  return (
    <View style={styles.identityCard}>
      <Text style={styles.strong}>{props.detail.product.displayName}</Text>
      <Text style={styles.note}>GTIN · {props.detail.product.barcode ?? "No verified barcode"}</Text>
      {previewFields.map((field) => (
        <View key={`${field.fieldName}:${field.provider}:${field.providerRecordId ?? ""}`}>
          <Text style={styles.note}>{field.fieldName.replace(/_/g, " ")}</Text>
          <Text style={styles.fieldValue}>{formatProductValue(field.value)}</Text>
          <Text style={styles.note}>{field.provider} · {new Date(field.fetchedAt).toLocaleDateString("de-DE")}</Text>
        </View>
      ))}
      <Button label="View product details and sources" secondary onPress={props.onOpen} />
    </View>
  );
}

function RecoverySourceCrop(props: {
  draftId: string;
  photo: RecoveryPhoto;
  candidate: RecoveryCandidate;
}) {
  const region = props.candidate.sourceRegion;
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  const [imageLoadError, setImageLoadError] = useState(false);
  const mediaSource = useMemo(
    () => recoveryPhotoMediaSource(props.draftId, props.photo.clientPhotoId),
    [props.draftId, props.photo.clientPhotoId],
  );
  const page = region?.page;

  useEffect(() => {
    if (page !== 0) {
      setImageSize(null);
      setImageLoadError(false);
      return;
    }
    let active = true;
    setImageSize(null);
    setImageLoadError(false);
    void Image.getSizeWithHeaders(mediaSource.uri, mediaSource.headers)
      .then((size) => {
        if (!active) return;
        if (Number.isFinite(size.width) && size.width > 0 && Number.isFinite(size.height) && size.height > 0) {
          setImageSize(size);
        } else {
          setImageLoadError(true);
        }
      })
      .catch(() => {
        if (active) setImageLoadError(true);
      });
    return () => {
      active = false;
    };
  }, [mediaSource, page]);

  if (!region) return null;
  if (region.page !== 0) {
    return <Text style={styles.note}>Source crop unavailable for page {region.page + 1}</Text>;
  }
  if (imageLoadError) return <Text style={styles.note}>Source crop unavailable</Text>;
  if (!imageSize) return <Text style={styles.note}>Loading source crop…</Text>;
  const layout = recoveryCropLayout(imageSize, region);
  if (!layout) return <Text style={styles.note}>Source region is outside the retained image</Text>;

  return (
    <View>
      <Text style={styles.note}>Source crop</Text>
      <View
        style={[
          styles.recoveryCrop,
          { width: layout.viewportWidth, height: layout.viewportHeight },
        ]}
      >
        <Image
          source={mediaSource}
          resizeMode="stretch"
          style={{
            position: "absolute",
            width: layout.imageWidth,
            height: layout.imageHeight,
            left: layout.imageLeft,
            top: layout.imageTop,
          }}
          onError={() => setImageLoadError(true)}
        />
      </View>
    </View>
  );
}

function RecoveryEvidenceSection(props: {
  draftId: string;
  photos: RecoveryPhoto[];
  pendingUpload: PendingRecoveryUpload | null;
  lines: ReceiptLineCandidate[];
  unresolvedLines: ReceiptLineCandidate[];
  products: ProductOption[];
  disabled: boolean;
  onChoosePhoto: () => void;
  onTakePhoto: () => void;
  onRetryUpload: () => Promise<boolean>;
  onRefresh: () => Promise<boolean>;
  onAssign: (args: {
    photo: RecoveryPhoto;
    candidate: RecoveryCandidate;
    line: ReceiptLineCandidate;
    productId: string;
  }) => Promise<boolean>;
  onReject: (photo: RecoveryPhoto, candidate: RecoveryCandidate) => Promise<boolean>;
}) {
  const [activeCandidateId, setActiveCandidateId] = useState<string | null>(null);
  const [selectedLineId, setSelectedLineId] = useState("");
  const [selectedProductId, setSelectedProductId] = useState("");
  const [productSearch, setProductSearch] = useState("");

  const productMap = useMemo(() => new Map(props.products.map((product) => [product.id, product])), [props.products]);
  const filteredProducts = props.products
    .filter((product) => product.displayName.toLowerCase().includes(productSearch.trim().toLowerCase()))
    .slice(0, 8);

  function startAssignment(candidate: RecoveryCandidate) {
    setActiveCandidateId(candidate.id);
    setSelectedLineId(
      candidate.suggestedLineId && props.unresolvedLines.some((line) => line.id === candidate.suggestedLineId)
        ? candidate.suggestedLineId
        : "",
    );
    setSelectedProductId(candidate.productId ?? "");
    setProductSearch("");
  }

  async function submitAssignment(photo: RecoveryPhoto, candidate: RecoveryCandidate) {
    const line = props.unresolvedLines.find((item) => item.id === selectedLineId);
    if (!line || !selectedProductId) return;
    const succeeded = await props.onAssign({ photo, candidate, line, productId: selectedProductId });
    if (succeeded) {
      setActiveCandidateId(null);
      setSelectedLineId("");
      setSelectedProductId("");
      setProductSearch("");
    }
  }

  return (
    <View style={styles.card}>
      <Text style={styles.sectionTitle}>Grouped package photo</Text>
      <Text style={styles.note}>
        Add one photo containing several unresolved packages. Photo evidence is retained separately and only an explicit assignment can change a receipt line.
      </Text>
      <View style={styles.actionRow}>
        <View style={styles.flexAction}><Button label="Take photo" secondary disabled={props.disabled} onPress={props.onTakePhoto} /></View>
        <View style={styles.flexAction}><Button label="Choose photo" secondary disabled={props.disabled} onPress={props.onChoosePhoto} /></View>
      </View>
      {props.pendingUpload ? (
        <View style={styles.identityCard}>
          <Text style={styles.strong}>Upload pending</Text>
          <Image source={{ uri: props.pendingUpload.uri }} style={styles.recoveryImage} resizeMode="contain" />
          <Text style={styles.note}>{props.pendingUpload.originalName}</Text>
          <Button label="Retry same upload" disabled={props.disabled} onPress={() => void props.onRetryUpload()} />
        </View>
      ) : null}
      {props.photos.length > 0 ? <Button label="Refresh retained evidence" secondary disabled={props.disabled} onPress={() => void props.onRefresh()} /> : null}
      {props.photos.map((photo) => (
        <View style={styles.recoveryPhotoCard} key={photo.id}>
          <Image source={recoveryPhotoMediaSource(props.draftId, photo.clientPhotoId)} style={styles.recoveryImage} resizeMode="contain" />
          <Text style={styles.note}>{photo.originalName} · {Math.max(1, Math.round(photo.sizeBytes / 1024))} KB</Text>
          {photo.candidates.length === 0 ? (
            <Text style={styles.empty}>No package detections were proposed. The photo is retained for retry or manual reconciliation.</Text>
          ) : photo.candidates.map((candidate) => {
            const accepted = candidate.assignments.find((assignment) => assignment.state === "accepted");
            const assignedLine = accepted ? props.lines.find((line) => line.id === accepted.lineId) : undefined;
            const matchedProduct = candidate.productId ? productMap.get(candidate.productId) : undefined;
            const acceptedProduct = accepted ? productMap.get(accepted.productId) : undefined;
            const suggestedLine = candidate.suggestedLineId
              ? props.unresolvedLines.find((line) => line.id === candidate.suggestedLineId)
              : undefined;
            const assignmentOpen = activeCandidateId === candidate.id;
            return (
              <View style={styles.identityCard} key={candidate.id}>
                <Text style={styles.strong}>{candidate.label ?? candidate.brand ?? candidate.barcode ?? "Detected package"}</Text>
                {candidate.brand && candidate.label !== candidate.brand ? <Text style={styles.note}>Brand · {candidate.brand}</Text> : null}
                {candidate.packQuantity ? <Text style={styles.note}>Pack · {quantity(candidate.packQuantity.value, candidate.packQuantity.unit)}</Text> : null}
                {candidate.barcode ? <Text style={styles.note}>Barcode · {candidate.barcode}</Text> : null}
                {candidate.confidence !== undefined ? <Text style={styles.note}>Confidence · {Math.round(candidate.confidence * 100)}%</Text> : null}
                <Text style={styles.note}>Source · {candidate.provider}{candidate.providerVersion ? ` ${candidate.providerVersion}` : ""}</Text>
                {candidate.sourceRegion ? (
                  <RecoverySourceCrop draftId={props.draftId} photo={photo} candidate={candidate} />
                ) : null}
                {candidate.productId ? (
                  <Text style={styles.note}>Matched product · {matchedProduct?.displayName ?? candidate.productId}</Text>
                ) : <Text style={styles.note}>No product identity proposed</Text>}
                {suggestedLine ? (
                  <Text style={styles.note}>
                    Suggested receipt line · {suggestedLine.rawText}
                    {candidate.suggestedLineScore !== undefined ? ` · ${Math.round(candidate.suggestedLineScore * 100)}%` : ""}
                  </Text>
                ) : null}
                {accepted ? (
                  <Text style={styles.success}>
                    Assigned · {assignedLine?.rawText ?? accepted.lineId} · {acceptedProduct?.displayName ?? accepted.productId}
                  </Text>
                ) : candidate.state === "rejected" ? (
                  <Text style={styles.warningText}>Detection rejected</Text>
                ) : (
                  <>
                    <Button
                      label={assignmentOpen ? "Close assignment" : "Assign detection"}
                      secondary
                      disabled={props.disabled || props.unresolvedLines.length === 0}
                      onPress={() => assignmentOpen ? setActiveCandidateId(null) : startAssignment(candidate)}
                    />
                    {assignmentOpen ? (
                      <View style={styles.assignmentEditor}>
                        <Text style={styles.strong}>Receipt line</Text>
                        {props.unresolvedLines.map((line) => (
                          <Pressable
                            key={line.id}
                            accessibilityRole="button"
                            style={[styles.choiceButton, selectedLineId === line.id && styles.choiceButtonSelected]}
                            onPress={() => {
                              setSelectedLineId(line.id);
                            }}
                          >
                            <Text style={styles.smallButtonText}>
                              {line.id === candidate.suggestedLineId ? "Suggested · " : ""}{line.rawText}
                            </Text>
                          </Pressable>
                        ))}
                        <Text style={styles.strong}>Product</Text>
                        {candidate.productId ? (
                          <Pressable
                            accessibilityRole="button"
                            style={[styles.choiceButton, selectedProductId === candidate.productId && styles.choiceButtonSelected]}
                            onPress={() => {
                              setSelectedProductId(candidate.productId ?? "");
                            }}
                          >
                            <Text style={styles.smallButtonText}>Detected · {matchedProduct?.displayName ?? candidate.productId}</Text>
                          </Pressable>
                        ) : null}
                        <TextInput
                          value={productSearch}
                          onChangeText={setProductSearch}
                          style={styles.productSearch}
                          placeholder="Search existing products"
                          editable={!props.disabled}
                        />
                        {filteredProducts.map((product) => (
                          <Pressable
                            key={product.id}
                            accessibilityRole="button"
                            style={[styles.choiceButton, selectedProductId === product.id && styles.choiceButtonSelected]}
                            onPress={() => {
                              setSelectedProductId(product.id);
                            }}
                          >
                            <Text style={styles.smallButtonText}>{product.displayName}</Text>
                          </Pressable>
                        ))}
                        <Button
                          label="Assign to selected line"
                          disabled={props.disabled || !selectedLineId || !selectedProductId}
                          onPress={() => void submitAssignment(photo, candidate)}
                        />
                      </View>
                    ) : null}
                    <Button label="Reject detection" secondary disabled={props.disabled} onPress={() => void props.onReject(photo, candidate)} />
                  </>
                )}
              </View>
            );
          })}
        </View>
      ))}
      <Text style={styles.note}>Manual product selection, barcode scanning, and catalogue search remain available in Product matching.</Text>
    </View>
  );
}

function ProductIdentitySection(props: {
  lines: ReceiptLineCandidate[];
  products: ProductOption[];
  matchingLineId: string | null;
  search: string;
  disabled: boolean;
  onSearch: (value: string) => void;
  onToggleMatch: (line: ReceiptLineCandidate) => void;
  onCreate: (line: ReceiptLineCandidate) => void;
  onCreateGeneric: (line: ReceiptLineCandidate) => void;
  onMatch: (line: ReceiptLineCandidate, product: ProductOption) => void;
  onReject: (line: ReceiptLineCandidate) => void;
  onBarcodeLookup: (line: ReceiptLineCandidate, barcode: string, barcodeType?: "upc_e") => Promise<void>;
  onSearchExternal: (line: ReceiptLineCandidate, query: string) => Promise<ExternalProductCandidate[]>;
  onChooseExternal: (line: ReceiptLineCandidate, product: ExternalProductCandidate) => void;
  onOpenProductDetail: (productId: string) => void;
}) {
  const [barcode, setBarcode] = useState("");
  const [externalQuery, setExternalQuery] = useState("");
  const [externalResults, setExternalResults] = useState<ExternalProductCandidate[]>([]);
  const [externalResultsLineId, setExternalResultsLineId] = useState<string | null>(null);
  const [scannerLineId, setScannerLineId] = useState<string | null>(null);
  const [scannerError, setScannerError] = useState<string | null>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const scanLockedRef = useRef(false);
  const lastScannedRef = useRef<string | null>(null);
  const filteredProducts = props.products
    .filter((product) => product.displayName.toLowerCase().includes(props.search.trim().toLowerCase()))
    .slice(0, 8);

  async function startScanner(line: ReceiptLineCandidate) {
    const currentPermission = permission?.granted ? permission : await requestPermission();
    if (!currentPermission.granted) {
      setScannerError("Camera permission is required to scan a barcode.");
      return;
    }
    scanLockedRef.current = false;
    lastScannedRef.current = null;
    setScannerError(null);
    setScannerLineId(line.id);
  }

  function handleBarcodeScanned(line: ReceiptLineCandidate, result: BarcodeScanningResult) {
    const scannedValue = result.data.trim();
    if (!scannedValue || scanLockedRef.current || lastScannedRef.current === scannedValue) return;
    scanLockedRef.current = true;
    lastScannedRef.current = scannedValue;
    setBarcode(scannedValue);
    setScannerLineId(null);
    const barcodeType = result.type === "upc_e" ? "upc_e" : undefined;
    void props.onBarcodeLookup(line, scannedValue, barcodeType).finally(() => {
      scanLockedRef.current = false;
    });
  }

  async function searchExternal(line: ReceiptLineCandidate) {
    const query = externalQuery.trim();
    if (query.length < 2) return;
    setExternalResultsLineId(line.id);
    setExternalResults(await props.onSearchExternal(line, query));
  }

  return (
    <View style={styles.identityList}>
      {props.lines.map((line) => {
        const unresolved = isUnresolvedProductId(line.productId);
        const selectedProduct = props.products.find((product) => product.id === line.productId);
        const isPicking = props.matchingLineId === line.id;
        return (
          <View style={styles.identityCard} key={line.id}>
            <Text style={styles.strong}>{line.rawText}</Text>
            <Text style={styles.note}>
              {unresolved ? "New label · identity not saved" : `Matched to ${selectedProduct?.displayName ?? line.rawText}`}
            </Text>
            <View style={styles.actionRow}>
              {unresolved ? (
                <SmallButton
                  label={`Remember ${line.rawText} as a new product after purchase confirmation`}
                  text="New"
                  disabled={props.disabled}
                  onPress={() => props.onCreate(line)}
                />
              ) : null}
              {unresolved ? (
                <SmallButton
                  label={`Save ${line.rawText} as a generic food after purchase confirmation`}
                  text="Generic"
                  disabled={props.disabled}
                  onPress={() => props.onCreateGeneric(line)}
                />
              ) : null}
              <SmallButton
                label={`${isPicking ? "Close" : "Match"} product for ${line.rawText}`}
                text={isPicking ? "Close" : "Match"}
                disabled={props.disabled}
                onPress={() => {
                  if (isPicking) {
                    setScannerLineId(null);
                    setExternalResults([]);
                    setExternalResultsLineId(null);
                  } else {
                    setExternalQuery(line.rawText);
                    setBarcode("");
                  }
                  props.onToggleMatch(line);
                }}
              />
              {!unresolved ? (
                <SmallButton
                  label={`Mark ${line.rawText} as the wrong product`}
                  text="Wrong"
                  disabled={props.disabled}
                  onPress={() => props.onReject(line)}
                />
              ) : null}
              {!unresolved ? (
                <SmallButton
                  label={`View details for ${selectedProduct?.displayName ?? line.rawText}`}
                  text="Details"
                  disabled={props.disabled || !line.productId}
                  onPress={() => line.productId && props.onOpenProductDetail(line.productId)}
                />
              ) : null}
            </View>
            {isPicking ? (
              <View style={styles.productPicker}>
                <TextInput
                  accessibilityLabel={`Search saved products for ${line.rawText}`}
                  placeholder="Search saved products"
                  value={props.search}
                  onChangeText={props.onSearch}
                  style={styles.productSearch}
                />
                {filteredProducts.length === 0 ? <Text style={styles.note}>No saved product matches this search.</Text> : null}
                {filteredProducts.map((product) => (
                  <Button
                    key={product.id}
                    label={`Use ${product.displayName}`}
                    secondary
                    disabled={props.disabled}
                    onPress={() => props.onMatch(line, product)}
                  />
                ))}
                <Text style={styles.sectionTitle}>Exact barcode lookup</Text>
                <TextInput
                  accessibilityLabel={`Barcode for ${line.rawText}`}
                  placeholder="EAN / UPC / GTIN"
                  value={barcode}
                  onChangeText={setBarcode}
                  keyboardType="number-pad"
                  maxLength={32}
                  style={styles.productSearch}
                />
                <View style={styles.actionRow}>
                  <SmallButton
                    label={`Scan barcode for ${line.rawText}`}
                    text="Scan"
                    disabled={props.disabled}
                    onPress={() => void startScanner(line)}
                  />
                  <SmallButton
                    label={`Look up exact barcode for ${line.rawText}`}
                    text="Look up"
                    disabled={props.disabled || barcode.trim().length < 8}
                    onPress={() => props.onBarcodeLookup(line, barcode.trim())}
                  />
                </View>
                {scannerError ? <Text accessibilityRole="alert" style={styles.error}>{scannerError}</Text> : null}
                {scannerLineId === line.id ? (
                  <View style={styles.scannerCard}>
                    <CameraView
                      style={styles.cameraPreview}
                      facing="back"
                      barcodeScannerSettings={{ barcodeTypes: ["ean13", "ean8", "upc_a", "upc_e", "itf14"] }}
                      onBarcodeScanned={(result) => handleBarcodeScanned(line, result)}
                    />
                    <Text style={styles.note}>Center the product barcode in the camera view.</Text>
                    <Button label="Close scanner" secondary onPress={() => setScannerLineId(null)} />
                  </View>
                ) : null}

                <Text style={styles.sectionTitle}>Search product catalogue</Text>
                <TextInput
                  accessibilityLabel={`Search online products for ${line.rawText}`}
                  placeholder="Product name or brand"
                  value={externalQuery}
                  onChangeText={setExternalQuery}
                  style={styles.productSearch}
                />
                <Button
                  label="Search Open Food Facts"
                  secondary
                  disabled={props.disabled || externalQuery.trim().length < 2}
                  onPress={() => void searchExternal(line)}
                />
                {externalResultsLineId === line.id ? externalResults.map((product) => (
                  <View style={styles.identityCard} key={product.barcode}>
                    <Text style={styles.strong}>{product.displayName}</Text>
                    <Text style={styles.note}>
                      {[product.brand, product.quantityText, product.barcode].filter(Boolean).join(" · ")}
                    </Text>
                    <Button
                      label="Verify exact barcode and use product"
                      disabled={props.disabled}
                      onPress={() => props.onChooseExternal(line, product)}
                    />
                  </View>
                )) : null}
                {externalResultsLineId === line.id && externalResults.length === 0 ? (
                  <Text style={styles.note}>No exact catalogue candidates found.</Text>
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function EditableReviewLine(props: {
  line: ReceiptLineCandidate;
  onSave: (line: ReceiptLineCandidate, paidMinor: number) => Promise<void>;
  disabled?: boolean;
}) {
  const [value, setValue] = useState((props.line.paidAmount.minor / 100).toFixed(2).replace(".", ","));
  const parsed = Number(value.trim().replace(",", "."));
  const paidMinor = Number.isFinite(parsed) ? Math.round(parsed * 100) : undefined;
  return (
    <View style={[styles.reviewLine, styles.reviewLineWarning]}>
      <View style={styles.itemText}>
        <Text style={styles.strong}>{props.line.rawText}</Text>
        <Text style={styles.warningText}>This line conflicts with receipt evidence or has low extraction confidence. Check it against the image.</Text>
        <View style={styles.amountEditRow}>
          <TextInput
            accessibilityLabel={`Amount for ${props.line.rawText}`}
            value={value}
            onChangeText={setValue}
            inputMode="decimal"
            style={styles.amountInput}
          />
          <Text>€</Text>
          <Button
            label={`Save ${props.line.rawText} amount`}
            onPress={() => paidMinor === undefined ? Promise.resolve() : props.onSave(props.line, paidMinor)}
            disabled={props.disabled || paidMinor === undefined}
          />
        </View>
      </View>
    </View>
  );
}

function SmallButton(props: { label: string; text: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      style={[styles.smallButton, props.disabled && styles.buttonDisabled]}
    >
      <Text style={styles.smallButtonText}>{props.text}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f4f2ed" },
  content: { paddingTop: 54, paddingHorizontal: 18, paddingBottom: 48, gap: 14 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  title: { fontSize: 34, fontWeight: "800", color: "#1f241f" },
  subtitle: { fontSize: 15, color: "#687067", marginTop: 2 },
  sectionTitle: { fontSize: 19, fontWeight: "700", color: "#2f352f", marginTop: 10 },
  button: { minHeight: 50, backgroundColor: "#26352b", borderRadius: 16, paddingHorizontal: 18, alignItems: "center", justifyContent: "center" },
  buttonSecondary: { backgroundColor: "#e6e7e1", borderWidth: 1, borderColor: "#d2d4cc" },
  buttonDisabled: { opacity: 0.45 },
  buttonText: { color: "white", fontSize: 16, fontWeight: "700" },
  buttonTextSecondary: { color: "#26352b" },
  link: { color: "#355d43", fontSize: 16, fontWeight: "700", padding: 10 },
  card: { backgroundColor: "white", borderRadius: 18, padding: 16, gap: 10 },
  noticeCard: { backgroundColor: "#eef4ec", borderRadius: 18, padding: 16, gap: 10, borderWidth: 1, borderColor: "#d1dfcf" },
  itemHeader: { flexDirection: "row", gap: 12, alignItems: "flex-start" },
  itemText: { flex: 1, gap: 3 },
  itemName: { fontSize: 17, fontWeight: "700", color: "#232823" },
  quantity: { fontSize: 18, fontWeight: "800", color: "#2c4934" },
  note: { color: "#717870", fontSize: 13 },
  actionRow: { flexDirection: "row", gap: 8 },
  flexAction: { flex: 1 },
  freshnessInfo: { gap: 3 },
  correctionRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  correctionInput: { width: 92, borderWidth: 1, borderColor: "#d2d4cc", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, backgroundColor: "white", fontSize: 15 },
  expiryInput: { width: 132, borderWidth: 1, borderColor: "#d2d4cc", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, backgroundColor: "white", fontSize: 15 },
  smallButton: { minHeight: 40, minWidth: 54, borderRadius: 12, backgroundColor: "#edf0ea", alignItems: "center", justifyContent: "center", paddingHorizontal: 10 },
  smallButtonText: { color: "#283c2f", fontWeight: "700" },
  receiptImage: { width: "100%", height: 250, borderRadius: 16, backgroundColor: "#e8e5df" },
  reviewLine: { flexDirection: "row", alignItems: "center", gap: 12, backgroundColor: "white", padding: 14, borderRadius: 14, marginBottom: 8 },
  reviewLineWarning: { backgroundColor: "#fff7e6", borderWidth: 1, borderColor: "#e4c47b" },
  warningText: { color: "#7c5b16", fontSize: 13 },
  amountEditRow: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 8 },
  amountInput: { minWidth: 84, borderWidth: 1, borderColor: "#c9ad70", borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, backgroundColor: "white", fontSize: 16 },
  identityList: { gap: 10 },
  identityCard: { backgroundColor: "#f8f8f5", borderRadius: 14, padding: 12, gap: 8 },
  recoveryPhotoCard: { backgroundColor: "#f8f8f5", borderRadius: 14, padding: 12, gap: 10 },
  recoveryImage: { width: "100%", height: 210, borderRadius: 12, backgroundColor: "#e8e5df" },
  recoveryCrop: { overflow: "hidden", borderRadius: 10, backgroundColor: "#e8e5df" },
  assignmentEditor: { gap: 8, paddingTop: 4 },
  choiceButton: { minHeight: 42, borderRadius: 10, borderWidth: 1, borderColor: "#d2d4cc", backgroundColor: "white", justifyContent: "center", paddingHorizontal: 12 },
  choiceButtonSelected: { backgroundColor: "#e5eee4", borderColor: "#78917d" },
  productPicker: { gap: 8 },
  productSearch: { minHeight: 44, borderWidth: 1, borderColor: "#d2d4cc", borderRadius: 10, paddingHorizontal: 12, backgroundColor: "white", fontSize: 15 },
  scannerCard: { backgroundColor: "#f0f1ec", borderRadius: 14, padding: 10, gap: 8 },
  cameraPreview: { width: "100%", height: 220, borderRadius: 10, overflow: "hidden" },
  fieldValue: { color: "#343b34", fontSize: 14, lineHeight: 20 },
  metricRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  summaryRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 8 },
  label: { color: "#656b64" },
  strong: { fontWeight: "700", color: "#252a25" },
  success: { backgroundColor: "#e8f4e7", color: "#2e5b35", padding: 12, borderRadius: 12 },
  error: { backgroundColor: "#fbe9e7", color: "#9b1c1c", padding: 12, borderRadius: 12 },
  empty: { color: "#747a73", paddingVertical: 18 },
  runtime: { fontSize: 12, color: "#858a84", textAlign: "center", marginTop: 8 },
});
