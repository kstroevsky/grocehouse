import * as ImagePicker from "expo-image-picker";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import type * as SQLite from "expo-sqlite";
import {
  type ReceiptLineCandidate,
  type StocktakeItem,
  type StocktakeSession,
} from "@groceries/domain";
import { getMobileAccessContext } from "./src/accessContext";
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
import { isUnresolvedProductId, quantity } from "./src/displayFormatting";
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
import { HistoryScreen } from "./src/historyScreen";
import { createInventoryMutationWorkflow } from "./src/inventoryMutationWorkflow";
import { KitchenScreen } from "./src/kitchenScreen";
import { freshnessLabel, isCalendarDate } from "./src/kitchenScreenModel";
import { ProductDetailScreen } from "./src/productDetailScreen";
import { useProductWorkflow } from "./src/productWorkflow";
import { createQueuedChangesWorkflow, queuedChangeLabel } from "./src/queuedChangesWorkflow";
import { releaseRecoveryPhotoSource, retainRecoveryPhotoSource } from "./src/recoveryMedia";
import { createReceiptQueue } from "./src/receiptQueue";
import { createReceiptConfirmationWorkflow } from "./src/receiptConfirmationWorkflow";
import { createReceiptIntakeWorkflow, type PendingRecoveryUpload } from "./src/receiptIntakeWorkflow";
import { ReceiptIntakeScreen } from "./src/receiptIntakeScreen";
import { createReceiptReviewWorkflow } from "./src/receiptReviewWorkflow";
import { ReceiptReviewScreen } from "./src/receiptReviewScreen";
import { startReceiptRecoveryEvidenceLoad } from "./src/receiptRecoveryEvidence";
import { releaseReceiptSource, retainReceiptSource } from "./src/receiptSource";
import {
  isActiveReceiptDraft,
  isActiveReceiptSession,
  replaceDraftForActiveDraft,
  replaceRecoveryPhotosForDraft,
} from "./src/receiptRecoveryState";
import { createStocktakeWorkflow } from "./src/stocktakeWorkflow";
import { StocktakeScreen } from "./src/stocktakeScreen";
import { parseStocktakeCount } from "./src/stocktakeScreenModel";

type Screen = "kitchen" | "intake" | "review" | "history" | "product" | "stocktake";

function recoveryClientId(prefix: "photo" | "assignment"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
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
    const parsedCount = parseStocktakeCount(stocktakeInput);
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
    return <StocktakeScreen
      stocktake={stocktake}
      input={stocktakeInput}
      busy={busy}
      message={message}
      error={error}
      onInputChange={setStocktakeInput}
      onReviewItem={reviewStocktakeItem}
      onApply={applyActiveStocktake}
      onCancel={cancelActiveStocktake}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "product" && productDetail) {
    return <ProductDetailScreen
      detail={productDetail}
      busy={busy}
      usdaQuery={usdaQuery}
      usdaCandidates={usdaCandidates}
      message={message}
      error={error}
      onRefreshPrices={refreshProductPrices}
      onUsdaQueryChange={setUsdaQuery}
      onSearchGenericFood={searchGenericFood}
      onSelectGenericFood={selectGenericFood}
      onBack={() => setScreen(productReturnScreen)}
    />;
  }

  if (screen === "review" && draft && session) {
    return <ReceiptReviewScreen
      draft={draft}
      sourceUri={session.source_uri}
      busy={busy}
      error={error}
      productOptions={productOptions}
      showProductMatching={showProductMatching}
      matchingLineId={matchingLineId}
      productSearch={productSearch}
      productDetail={productDetail}
      recoveryPhotos={recoveryPhotos}
      recoveryUpload={recoveryUpload}
      confirmationNeedsRecovery={confirmationNeedsRecovery}
      onToggleProductMatching={() => setShowProductMatching((shown) => !shown)}
      onProductSearchChange={setProductSearch}
      onToggleMatch={(line) => {
        setMatchingLineId((current) => current === line.id ? null : line.id);
        setProductSearch("");
      }}
      onCreateProduct={rememberProductIdentity}
      onCreateGenericProduct={rememberGenericProductIdentity}
      onMatchProduct={matchProductIdentity}
      onRejectProduct={rejectProductIdentity}
      onBarcodeLookup={lookupProductBarcode}
      onSearchExternal={searchExternalProducts}
      onChooseExternal={chooseExternalProduct}
      onOpenProductDetail={(productId) => openProductDetail(productId, "review")}
      onChooseRecoveryPhoto={chooseRecoveryPhoto}
      onTakeRecoveryPhoto={takeRecoveryPhoto}
      onRetryRecoveryUpload={() => recoveryUpload ? submitRecoveryUpload(recoveryUpload) : Promise.resolve(false)}
      onRefreshRecoveryEvidence={refreshRecoveryEvidence}
      onAssignRecoveryEvidence={assignRecoveryEvidence}
      onRejectRecoveryEvidence={rejectRecoveryEvidence}
      onSaveReviewedAmount={saveReviewedAmount}
      onDecideDuplicate={decideDuplicate}
      onRecoverConfirmation={recoverReceiptConfirmation}
      onConfirmPurchase={confirmPurchase}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "intake") {
    return <ReceiptIntakeScreen
      session={session}
      busy={busy}
      databaseReady={Boolean(db)}
      message={message}
      error={error}
      onAnalyze={analyzeReceipt}
      onTakePhoto={takeReceipt}
      onChooseImage={chooseReceipt}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "history") {
    return <HistoryScreen
      matchingMetrics={matchingMetrics}
      purchases={purchases}
      prices={prices}
      movements={movements}
      onBack={() => setScreen("kitchen")}
    />;
  }

  return <KitchenScreen
    databaseReady={Boolean(db)}
    busy={busy}
    session={session}
    stocktake={stocktake}
    failedOperations={failedOperations}
    message={message}
    error={error}
    pantry={pantry}
    correctionInputs={correctionInputs}
    expiryInputs={expiryInputs}
    canUndo={Boolean(undoableMovement)}
    pending={pending}
    failedQueued={failedQueued}
    schema={schema}
    onShowHistory={() => setScreen("history")}
    onAddPurchase={() => setScreen("intake")}
    onTakeReceipt={takeReceipt}
    onChooseReceipt={chooseReceipt}
    onResumeReview={resumeReview}
    onResumeStocktake={() => setScreen("stocktake")}
    onStartStocktake={startStocktake}
    onDiscardFailedChange={discardFailedQueuedChange}
    onOpenProductDetail={(productId) => openProductDetail(productId, "kitchen")}
    onStockAction={applyStockAction}
    onMarkOpened={markLotOpened}
    onExpiryInputChange={(lotId, value) => setExpiryInputs((current) => ({ ...current, [lotId]: value }))}
    onSavePrintedExpiry={savePrintedExpiry}
    onAssessFreshness={assessLotFreshness}
    onCorrectionInputChange={(lotId, value) => setCorrectionInputs((current) => ({ ...current, [lotId]: value }))}
    onApplyCorrection={applyStockCorrection}
    onUndoLast={undoLast}
    onRetryQueuedChanges={retryQueuedChanges}
    onSyncHousehold={syncHouseholdNow}
  />;
}
