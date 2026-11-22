import { StatusBar } from "expo-status-bar";
import * as ImagePicker from "expo-image-picker";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState, Image, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type * as SQLite from "expo-sqlite";
import {
  evaluateReceiptIntegrity,
  receiptLineApprovalState,
  type ReceiptLineCandidate,
  type StocktakeItem,
  type StocktakeSession,
} from "@groceries/domain";
import { getMobileAccessContext } from "./src/accessContext";
import { Button, SmallButton } from "./src/appControls";
import { styles } from "./src/appStyles";
import {
  applyStocktake,
  createStocktake,
  fetchHouseholdPantrySync,
  fetchHouseholdSnapshot,
  fetchDraft,
  fetchOpenStocktake,
  fetchProductDetail,
  fetchRecoveryPhotos,
  lookupDraftLineBarcode,
  searchDraftLineProducts,
  stockAction,
  updateStocktakeItem,
  type MovementItem,
  type ExternalProductCandidate,
  type MatchingMetrics,
  type PantryItem,
  type PriceHistoryItem,
  type ProductOption,
  type PurchaseItem,
  type RecoveryCandidate,
  type RecoveryPhoto,
  type ReviewDraft,
  type UsdaFoodCandidate,
} from "./src/api";
import { euro, formatProductValue, isUnresolvedProductId, quantity } from "./src/displayFormatting";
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
import { type ReplayDispatchResult } from "./src/outbox";
import { createOutboxReplayCoordinator, dispatchMobileOutboxOperation } from "./src/outboxReplay";
import { createOutboxReplayApplication } from "./src/outboxReplayApplication";
import { createHouseholdSyncWorkflow } from "./src/householdSyncWorkflow";
import { createInventoryMutationWorkflow } from "./src/inventoryMutationWorkflow";
import { useProductWorkflow } from "./src/productWorkflow";
import { createQueuedChangesWorkflow, queuedChangeLabel } from "./src/queuedChangesWorkflow";
import { releaseRecoveryPhotoSource, retainRecoveryPhotoSource } from "./src/recoveryMedia";
import { createReceiptQueue } from "./src/receiptQueue";
import { createReceiptConfirmationWorkflow, isPendingReceiptLine } from "./src/receiptConfirmationWorkflow";
import { createReceiptIntakeWorkflow, type PendingRecoveryUpload } from "./src/receiptIntakeWorkflow";
import { createReceiptReviewWorkflow } from "./src/receiptReviewWorkflow";
import { startReceiptRecoveryEvidenceLoad } from "./src/receiptRecoveryEvidence";
import {
  ProductDetailPreview,
  ProductIdentitySection,
  RecoveryEvidenceSection,
  ReviewSection,
} from "./src/receiptReviewPresentation";
import { releaseReceiptSource, retainReceiptSource } from "./src/receiptSource";
import {
  isActiveReceiptDraft,
  isActiveReceiptSession,
  replaceDraftForActiveDraft,
  replaceRecoveryPhotosForDraft,
} from "./src/receiptRecoveryState";
import { createStocktakeWorkflow } from "./src/stocktakeWorkflow";

type Screen = "kitchen" | "intake" | "review" | "history" | "product" | "stocktake";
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

function recoveryClientId(prefix: "photo" | "assignment"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function priceBasisLabel(item: PriceHistoryItem): string {
  const basis = item.basis;
  if (basis.kind === "line") return "receipt line";
  if (basis.kind === "package") return `${basis.packages} package${basis.packages === 1 ? "" : "s"}`;
  if (basis.kind === "piece") return `${basis.pieces} piece${basis.pieces === 1 ? "" : "s"}`;
  return quantity(basis.quantity.value, basis.quantity.unit);
}

function operationId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
  const [schema, setSchema] = useState("starting");
  const [pending, setPending] = useState(0);
  const [failedQueued, setFailedQueued] = useState(0);
  const [failedOperations, setFailedOperations] = useState<OutboxRow[]>([]);
  const [confirmationNeedsRecovery, setConfirmationNeedsRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const {
    productDetail,
    productReturnScreen,
    usdaQuery,
    usdaCandidates,
    setUsdaQuery,
    setProductDetail,
    openProductDetail,
    refreshProductPrices,
    searchGenericFood,
    selectGenericFood,
  } = useProductWorkflow<Screen>({
    initialReturnTo: "kitchen",
    runBusy: withBusy,
    setMessage,
    showProductScreen: () => setScreen("product"),
  });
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

  function householdSyncWorkflow(database: SQLite.SQLiteDatabase) {
    return createHouseholdSyncWorkflow<ReceiptSessionRow, OutboxRow>({
      refreshTail: stateRefreshTail,
      sessionGeneration: () => sessionGenerationRef.current,
      sessionTransitioning: () => sessionTransitionRef.current,
      schemaVersion: () => schemaVersion(database),
      unresolvedOutbox: () => unresolvedOutbox(database, access),
      readPantryCache: () => readPantryCache(database, access),
      readHouseholdReadCache: () => readHouseholdReadCache(database, access),
      activeReceiptSession: () => activeReceiptSession(database, access),
      householdSyncRevision: () => householdSyncRevision(database, access),
      fetchHouseholdPantrySync,
      replacePantryCacheFromSync: (pantry, revision) => replacePantryCacheFromSync(database, access, pantry, revision),
      householdSnapshotRevision: () => householdSnapshotRevision(database, access),
      fetchHouseholdSnapshot,
      replaceHouseholdSnapshotFromSync: (snapshot, revision) => replaceHouseholdSnapshotFromSync(
        database,
        access,
        snapshot.pantry,
        {
          stocktake: snapshot.stocktake,
          movements: snapshot.movements,
          purchases: snapshot.purchases,
          prices: snapshot.prices,
          products: snapshot.products,
          matchingMetrics: snapshot.matchingMetrics,
        },
        revision,
      ),
      replayQueuedOperations: () => replayQueuedOperations(database),
      replaceCachedStocktake: (stocktake) => replaceCachedStocktake(database, access, stocktake),
      fetchOpenStocktake,
      setSchema,
      setPending,
      setFailedQueued,
      setFailedOperations,
      setPantry,
      setStocktake,
      setMovements,
      setPurchases,
      setPrices,
      setProducts,
      setMatchingMetrics,
      setActiveSession,
      setRecoveryUpload,
      setConfirmationNeedsRecovery,
    });
  }

  function refreshLocal(database: SQLite.SQLiteDatabase): Promise<void> {
    return householdSyncWorkflow(database).refreshLocal();
  }

  function refreshHouseholdPantry(database: SQLite.SQLiteDatabase): Promise<void> {
    return householdSyncWorkflow(database).refreshHouseholdPantry();
  }

  function refreshRemote(database: SQLite.SQLiteDatabase): Promise<void> {
    return householdSyncWorkflow(database).refreshRemote();
  }

  function createReplayCoordinator(database: SQLite.SQLiteDatabase) {
    const application = createOutboxReplayApplication<ReceiptSessionRow, PendingRecoveryUpload>({
      markReceiptForReview: (args) => markReceiptForReview(database, access, args),
      receiptSession: (sessionId) => receiptSession(database, access, sessionId),
      activeReceiptSession: () => activeReceiptSession(database, access),
      isActiveReceiptSession: (sessionId) => isActiveReceiptSession(activeSessionIdRef.current, sessionId),
      replacePantryCache: (pantry) => replacePantryCache(database, access, pantry),
      renewReceiptConfirmationOperation: (sessionId) => renewReceiptConfirmationOperation(database, access, sessionId),
      completeReceiptSession: (sessionId) => completeReceiptSession(database, access, sessionId),
      isActiveReceiptDraft: (sessionId, draftId) => isActiveReceiptDraft(
        activeSessionIdRef.current,
        activeDraftIdRef.current,
        sessionId,
        draftId,
      ),
      replaceCachedStocktake: (stocktake) => replaceCachedStocktake(database, access, stocktake),
      activeDraftId: () => activeDraftIdRef.current,
      setActiveDraft,
      setActiveSession,
      updateActiveDraft,
      updateRecoveryPhotos: (update) => setRecoveryPhotos(update),
      updateRecoveryUpload: (update) => setRecoveryUpload(update),
      setMessage,
      setScreen,
    });
    return createOutboxReplayCoordinator({
      pendingRows: () => pendingOutbox(database, access),
      claim: (operationId) => markOperationSending(database, access, operationId),
      dispatch: dispatchMobileOutboxOperation,
      apply: application.apply,
      clear: (operationId) => clearOperation(database, access, operationId),
      markFailed: (operationId, error) => markOperationFailed(database, access, operationId, error),
      markPending: (operationId, error) => markOperationPending(database, access, operationId, error),
      releaseRecoveryPhotoSource,
    });
  }

  async function replayQueuedOperations(database: SQLite.SQLiteDatabase): Promise<{ succeeded: number; failed: number }> {
    return createReplayCoordinator(database).replayQueuedOperations();
  }

  async function replayThroughOperation(
    database: SQLite.SQLiteDatabase,
    operationId: string,
  ): Promise<ReplayDispatchResult | null> {
    return createReplayCoordinator(database).replayThroughOperation(operationId);
  }

  function receiptIntakeWorkflow(database: SQLite.SQLiteDatabase) {
    return createReceiptIntakeWorkflow({
      currentSession: () => session,
      currentDraft: () => draft,
      activeSessionId: () => activeSessionIdRef.current,
      activeDraftId: () => activeDraftIdRef.current,
      beginSessionTransition: () => {
        const previous = {
          sessionId: activeSessionIdRef.current,
          draftId: activeDraftIdRef.current,
        };
        sessionTransitionRef.current = true;
        sessionGenerationRef.current += 1;
        activeSessionIdRef.current = null;
        activeDraftIdRef.current = null;
        return previous;
      },
      restoreSessionTransition: (previous) => {
        sessionTransitionRef.current = false;
        sessionGenerationRef.current += 1;
        activeSessionIdRef.current = previous.sessionId;
        activeDraftIdRef.current = previous.draftId;
      },
      activateSession: (next) => {
        sessionTransitionRef.current = false;
        setActiveSession(next);
        setActiveDraft(null);
        setRecoveryPhotos([]);
        setRecoveryUpload(null);
        setScreen("intake");
      },
      createSession: (source) => createReceiptSession(database, access, source),
      retainReceiptSource,
      releaseReceiptSource,
      retainRecoveryPhotoSource,
      releaseRecoveryPhotoSource,
      nextClientId: recoveryClientId,
      now: Date.now,
      enqueueOperation: (operation) => enqueueOperation(database, access, operation),
      replayThroughOperation: (operationId) => replayThroughOperation(database, operationId),
      outboxOperation: (operationId) => outboxOperation(database, access, operationId),
      refreshLocal: () => refreshLocal(database),
      setRecoveryUpload,
      setMessage,
      setScreen,
    });
  }

  function receiptQueue(database: SQLite.SQLiteDatabase) {
    return createReceiptQueue({
      enqueue: (operation) => enqueueOperation(database, access, operation),
      replayThrough: (operationId) => replayThroughOperation(database, operationId),
      getOperation: (operationId) => outboxOperation(database, access, operationId),
      activeDraftId: () => activeDraftIdRef.current,
      fetchDraft,
      fetchRecoveryPhotos,
      updateActiveDraft,
      replaceRecoveryPhotos: (draftId, photos) => setRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
        activeDraftIdRef.current,
        draftId,
        current,
        photos,
      )),
      setMessage,
      nextOperationId: operationId,
      queuedChangeLabel,
    });
  }

  function receiptReviewCoordinator(database: SQLite.SQLiteDatabase) {
    return createReceiptReviewWorkflow({
      currentSession: () => session,
      currentDraft: () => draft,
      isCurrentDraft: isCurrentReceiptDraft,
      queue: receiptQueue(database),
      fetchProductDetail,
      searchExternalProducts: searchDraftLineProducts,
      fetchRecoveryPhotos,
      hasRecoveryPhotos: () => recoveryPhotos.length > 0,
      updateActiveDraft,
      replaceRecoveryPhotos: (draftId, photos) => setRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
        activeDraftIdRef.current,
        draftId,
        current,
        photos,
      )),
      setProductDetail,
      setMatchingLineId,
      setProductSearch,
      setMessage,
      nextClientId: recoveryClientId,
    });
  }

  function receiptConfirmationWorkflow(database: SQLite.SQLiteDatabase) {
    return createReceiptConfirmationWorkflow<ReceiptSessionRow, OutboxRow>({
      currentSession: () => session,
      currentDraft: () => draft,
      isCurrentSession: (sessionId) => isActiveReceiptSession(activeSessionIdRef.current, sessionId),
      isCurrentDraft: isCurrentReceiptDraft,
      activeReceiptSession: () => activeReceiptSession(database, access),
      receiptSession: (sessionId) => receiptSession(database, access, sessionId),
      fetchDraft,
      enqueueOperation: (operation) => enqueueOperation(database, access, operation),
      replayThrough: (operationId) => replayThroughOperation(database, operationId),
      getOperation: (operationId) => outboxOperation(database, access, operationId),
      recoverFailedConfirmation: (sessionId) => recoverFailedReceiptConfirmation(database, access, sessionId),
      refreshLocal: () => refreshLocal(database),
      refreshRemote: () => refreshRemote(database),
      setActiveSession,
      setActiveDraft,
      updateActiveDraft,
      setPantry,
      setMessage,
      setScreen,
    });
  }

  function synchronizeHouseholdState(database: SQLite.SQLiteDatabase): Promise<{ succeeded: number; failed: number }> {
    return householdSyncWorkflow(database).synchronize();
  }

  function refreshAfterFailedOperation(database: SQLite.SQLiteDatabase, row: OutboxRow | null): Promise<void> {
    return householdSyncWorkflow(database).refreshAfterFailedOperation(row);
  }

  function stocktakeWorkflow(database: SQLite.SQLiteDatabase) {
    return createStocktakeWorkflow({
      unresolvedRows: () => unresolvedOutbox(database, access),
      enqueue: (operation) => enqueueOperation(database, access, operation),
      replayThrough: (operationId) => replayThroughOperation(database, operationId),
      getOperation: (operationId) => outboxOperation(database, access, operationId),
      refreshLocal: () => refreshLocal(database),
      refreshFailed: (row) => refreshAfterFailedOperation(database, row),
      refreshOpenStocktakeCache: async () => {
        await replaceCachedStocktake(database, access, await fetchOpenStocktake());
      },
      nextOperationId: operationId,
    });
  }

  function inventoryMutationWorkflow(database: SQLite.SQLiteDatabase) {
    return createInventoryMutationWorkflow<OutboxRow>({
      enqueue: (operation) => enqueueOperation(database, access, operation),
      replayQueuedOperations: () => replayQueuedOperations(database),
      getOperation: (operationId) => outboxOperation(database, access, operationId),
      refreshLocal: () => refreshLocal(database),
      refreshUnresolved: (row) => refreshAfterFailedOperation(database, row),
      refreshRemote: () => refreshRemote(database),
      nextOperationId: operationId,
    });
  }

  function queuedChangesWorkflow(database: SQLite.SQLiteDatabase) {
    return createQueuedChangesWorkflow<OutboxRow>({
      replayQueuedOperations: () => replayQueuedOperations(database),
      refreshLocal: () => refreshLocal(database),
      unresolvedRows: () => unresolvedOutbox(database, access),
      refreshRemote: () => refreshRemote(database),
      refreshHouseholdPantry: () => refreshHouseholdPantry(database),
      discardFailedOperation: (operationId) => discardFailedOperation(database, access, operationId),
      synchronizeHouseholdState: () => synchronizeHouseholdState(database),
    });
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
    return startReceiptRecoveryEvidenceLoad({
      fetchRecoveryPhotos,
      isCurrentDraft: isCurrentReceiptDraft,
      replaceRecoveryPhotos: (draftId, photos) => setRecoveryPhotos((current) => replaceRecoveryPhotosForDraft(
        activeDraftIdRef.current,
        draftId,
        current,
        photos,
      )),
      reportError: (reason) => setError(reason instanceof Error ? reason.message : String(reason)),
    }, { sessionId, draftId: draft.id });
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

  async function chooseReceipt() {
    if (!db) return;
    await withBusy(async () => {
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 });
      if (result.canceled || !result.assets[0]) return;
      await receiptIntakeWorkflow(db).startReceiptSession(result.assets[0]);
    });
  }

  async function takeReceipt() {
    if (!db) return;
    await withBusy(async () => {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) throw new Error("Camera permission is required to take a receipt photo.");
      const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 });
      if (result.canceled || !result.assets[0]) return;
      await receiptIntakeWorkflow(db).startReceiptSession(result.assets[0]);
    });
  }

  async function submitRecoveryUpload(upload: PendingRecoveryUpload): Promise<boolean> {
    if (!db) return false;
    return withBusy(() => receiptIntakeWorkflow(db).submitRecoveryUpload(upload));
  }

  async function chooseRecoveryPhoto() {
    if (!db || !draft) return;
    await withBusy(async () => {
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 });
      if (result.canceled || !result.assets[0]) return;
      await receiptIntakeWorkflow(db).enqueueRecoveryUpload(result.assets[0]);
    });
  }

  async function takeRecoveryPhoto() {
    if (!db || !draft) return;
    await withBusy(async () => {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) throw new Error("Camera permission is required to take a package photo.");
      const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 });
      if (result.canceled || !result.assets[0]) return;
      await receiptIntakeWorkflow(db).enqueueRecoveryUpload(result.assets[0]);
    });
  }

  async function refreshRecoveryEvidence(): Promise<boolean> {
    if (!db) return false;
    return withBusy(async () => {
      await receiptReviewCoordinator(db).refreshRecoveryEvidence();
    });
  }

  async function assignRecoveryEvidence(args: {
    photo: RecoveryPhoto;
    candidate: RecoveryCandidate;
    line: ReceiptLineCandidate;
    productId: string;
  }): Promise<boolean> {
    if (!db) return false;
    let assigned = false;
    const completed = await withBusy(async () => {
      assigned = await receiptReviewCoordinator(db).assignRecoveryEvidence(args);
    });
    return completed && assigned;
  }


  async function rejectRecoveryEvidence(photo: RecoveryPhoto, candidate: RecoveryCandidate): Promise<boolean> {
    if (!db) return false;
    let rejected = false;
    const completed = await withBusy(async () => {
      rejected = await receiptReviewCoordinator(db).rejectRecoveryEvidence(photo, candidate);
    });
    return completed && rejected;
  }

  async function analyzeReceipt() {
    if (!db) return;
    await withBusy(() => receiptIntakeWorkflow(db).analyzeReceipt());
  }

  async function saveReviewedAmount(line: ReceiptLineCandidate, paidMinor: number) {
    if (!db) return;
    await withBusy(() => receiptReviewCoordinator(db).saveReviewedAmount(line, paidMinor));
  }

  async function rememberProductIdentity(line: ReceiptLineCandidate) {
    if (!db) return;
    await withBusy(() => receiptReviewCoordinator(db).rememberProductIdentity(line, "create"));
  }

  async function rememberGenericProductIdentity(line: ReceiptLineCandidate) {
    if (!db) return;
    await withBusy(() => receiptReviewCoordinator(db).rememberProductIdentity(line, "create_generic"));
  }

  async function matchProductIdentity(line: ReceiptLineCandidate, product: ProductOption) {
    if (!db) return;
    await withBusy(() => receiptReviewCoordinator(db).matchProductIdentity(line, product));
  }

  async function lookupProductBarcode(line: ReceiptLineCandidate, barcode: string, barcodeType?: "upc_e") {
    if (!db) return;
    await withBusy(() => receiptReviewCoordinator(db).lookupProductBarcode(line, barcode, barcodeType));
  }

  async function searchExternalProducts(line: ReceiptLineCandidate, query: string): Promise<ExternalProductCandidate[]> {
    if (!db) return [];
    let found: ExternalProductCandidate[] = [];
    await withBusy(async () => {
      found = await receiptReviewCoordinator(db).searchExternalProducts(line, query);
    });
    return found;
  }

  async function chooseExternalProduct(line: ReceiptLineCandidate, product: ExternalProductCandidate) {
    if (!db) return;
    await withBusy(() => receiptReviewCoordinator(db).chooseExternalProduct(line, product));
  }

  async function rejectProductIdentity(line: ReceiptLineCandidate) {
    if (!db) return;
    await withBusy(() => receiptReviewCoordinator(db).rejectProductIdentity(line));
  }

  async function resumeReview() {
    if (!db) return;
    await withBusy(() => receiptConfirmationWorkflow(db).resumeReview());
  }

  async function confirmPurchase() {
    if (!db) return;
    await withBusy(() => receiptConfirmationWorkflow(db).confirmPurchase());
  }

  async function decideDuplicate(action: "same_purchase" | "distinct_purchase") {
    if (!db) return;
    await withBusy(() => receiptReviewCoordinator(db).decideDuplicate(action));
  }

  async function applyStockAction(item: PantryItem, kind: "consume" | "discard", amount: number) {
    if (!db) return;
    await withBusy(async () => {
      const outcome = await inventoryMutationWorkflow(db).applyStockAction(item, kind, amount, () => {
        setMessage(kind === "discard" ? `Discarded ${item.displayName}` : `Used ${item.displayName}`);
      });
      if (outcome.status !== "applied") {
        setMessage(outcome.status === "needs_review"
          ? `${item.displayName} change needs review`
          : `${item.displayName} change queued for retry`);
      }
    });
  }

  async function applyStockCorrection(item: PantryItem, correctedRemaining: number) {
    if (!db) return;
    await withBusy(async () => {
      const outcome = await inventoryMutationWorkflow(db).applyStockCorrection(item, correctedRemaining, () => {
        setCorrectionInputs((current) => {
          const next = { ...current };
          delete next[item.lotId];
          return next;
        });
        setMessage(`Corrected ${item.displayName} to ${quantity(correctedRemaining, item.unit)}`);
      });
      if (outcome.status !== "applied") {
        setMessage(outcome.status === "needs_review"
          ? `${item.displayName} correction needs review`
          : `${item.displayName} correction queued for retry`);
      }
    });
  }

  async function markLotOpened(item: PantryItem) {
    if (!db || item.openedAt) return;
    await withBusy(async () => {
      const outcome = await inventoryMutationWorkflow(db).markLotOpened(item, () => {
        setMessage(`Opened ${item.displayName}`);
      });
      if (outcome.status !== "applied") {
        setMessage(outcome.status === "needs_review"
          ? `${item.displayName} open state needs review`
          : `${item.displayName} open state queued for retry`);
      }
    });
  }

  async function savePrintedExpiry(item: PantryItem, date: string) {
    if (!db || item.printedExpiry || !isCalendarDate(date)) return;
    await withBusy(async () => {
      const outcome = await inventoryMutationWorkflow(db).savePrintedExpiry(item, date, () => {
        setExpiryInputs((current) => {
          const next = { ...current };
          delete next[item.lotId];
          return next;
        });
        setMessage(`Saved printed expiry for ${item.displayName}`);
      });
      if (outcome.status !== "applied") {
        setMessage(outcome.status === "needs_review"
          ? `${item.displayName} printed expiry needs review`
          : `${item.displayName} printed expiry queued for retry`);
      }
    });
  }

  async function assessLotFreshness(
    item: PantryItem,
    assessment: NonNullable<PantryItem["freshnessAssessment"]>["assessment"],
  ) {
    if (!db) return;
    await withBusy(async () => {
      const outcome = await inventoryMutationWorkflow(db).assessLotFreshness(item, assessment, () => {
        setMessage(`${item.displayName} marked ${freshnessLabel(assessment).toLowerCase()}`);
      });
      if (outcome.status !== "applied") {
        setMessage(outcome.status === "needs_review"
          ? `${item.displayName} freshness assessment needs review`
          : `${item.displayName} freshness assessment queued for retry`);
      }
    });
  }

  async function startStocktake() {
    if (!db) return;
    await withBusy(async () => {
      const outcome = await stocktakeWorkflow(db).start();
      if (outcome.status === "blocked") {
        setMessage("Stocktake start needs recovery before it can be tried again.");
        return;
      }
      if (outcome.status === "needs_review") {
        setMessage("Stocktake start needs review before it can be tried again.");
        return;
      }
      if (outcome.status === "queued") {
        setMessage("Stocktake start queued and will retry automatically when household changes can sync.");
        return;
      }
      setStocktake(outcome.stocktake);
      setStocktakeInput("");
      setScreen("stocktake");
      setMessage(outcome.resumed ? "Open stocktake resumed" : "Stocktake started");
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
      const outcome = await stocktakeWorkflow(db).reviewItem({
        stocktakeId: stocktake.id,
        item,
        action,
        ...(action === "count" ? { countedRemaining: parsedCount } : {}),
        afterEnqueue: () => setStocktakeInput(""),
      });
      if (outcome.status === "queued") {
        setMessage(`${item.displayName} stocktake update queued for retry`);
      }
    });
  }

  async function cancelActiveStocktake() {
    if (!db || !stocktake) return;
    await withBusy(async () => {
      const outcome = await stocktakeWorkflow(db).cancel({
        stocktakeId: stocktake.id,
        afterEnqueue: () => {
          setStocktakeInput("");
          setScreen("kitchen");
        },
      });
      setMessage(
        outcome.status === "cancelled"
          ? "Stocktake cancelled. Pantry was unchanged."
          : "Stocktake cancellation queued and will retry automatically when earlier household changes can sync.",
      );
    });
  }

  async function applyActiveStocktake() {
    if (!db || !stocktake) return;
    await withBusy(async () => {
      const outcome = await stocktakeWorkflow(db).apply(stocktake.id);
      if (outcome.status === "queued") {
        setScreen("kitchen");
        setMessage("Stocktake apply is queued and will retry automatically when household changes can sync.");
        return;
      }
      setStocktakeInput("");
      setScreen("kitchen");
      setMessage(
        outcome.correctionCount === 0
          ? "Stocktake applied. No quantity changes were needed."
          : `Stocktake applied with ${outcome.correctionCount} correction${outcome.correctionCount === 1 ? "" : "s"}.`,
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
      const outcome = await inventoryMutationWorkflow(db).undoMovement(undoableMovement, () => {
        setMessage(`Undid ${undoableMovement.kind} for ${undoableMovement.displayName}`);
      });
      if (outcome.status !== "applied") {
        setMessage(outcome.status === "needs_review"
          ? `Undo for ${undoableMovement.displayName} needs review`
          : `Undo for ${undoableMovement.displayName} queued for retry`);
      }
    });
  }

  async function retryQueuedChanges() {
    if (!db) return;
    await withBusy(async () => {
      const { recovered, failed } = await queuedChangesWorkflow(db).retryQueuedChanges();
      setMessage(
        failed === 0
          ? `Recovered ${recovered} queued change${recovered === 1 ? "" : "s"}`
          : `Recovered ${recovered} · ${failed} failed change${failed === 1 ? "" : "s"} still need review`,
      );
    });
  }

  async function discardFailedQueuedChange(row: OutboxRow) {
    if (!db) return;
    await withBusy(async () => {
      const result = await queuedChangesWorkflow(db).discardFailedQueuedChange(row);
      if (result.status === "protected") return;
      setMessage(
        result.recovered > 0
          ? `Discarded failed ${queuedChangeLabel(row.kind)} · recovered ${result.recovered} queued change${result.recovered === 1 ? "" : "s"}`
          : `Discarded failed ${queuedChangeLabel(row.kind)}`,
      );
    });
  }

  async function syncHouseholdNow() {
    if (!db) return;
    await withBusy(async () => {
      const { failed, pending: stillPending } = await queuedChangesWorkflow(db).syncHouseholdNow();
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
    if (!db) return;
    await withBusy(() => receiptConfirmationWorkflow(db).recoverConfirmation());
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
