import * as ImagePicker from "expo-image-picker";
import { useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import type * as SQLite from "expo-sqlite";
import {
  type StocktakeSession,
} from "@groceries/domain";
import { getMobileAccessContext } from "./src/accessContext";
import {
  fetchRecoveryPhotos,
  lookupDraftLineBarcode,
  type MovementItem,
  type MatchingMetrics,
  type PantryItem,
  type PriceHistoryItem,
  type ProductOption,
  type PurchaseItem,
  type RecoveryPhoto,
  type ReviewDraft,
  type UsdaFoodCandidate,
} from "./src/api";
import { isUnresolvedProductId } from "./src/displayFormatting";
import {
  recoverInterruptedOperations,
  type OutboxRow,
  type ReceiptSessionRow,
} from "./src/localDb";
import { openLocalDatabase } from "./src/localDb/database";
import { initializeHouseholdDatabase, subscribeToForegroundSync } from "./src/householdLifecycle";
import { createMobileHouseholdRuntime } from "./src/mobileHouseholdRuntime";
import { createMobileInventoryActions } from "./src/mobileInventory";
import { createMobileQueuedChangesActions } from "./src/mobileQueuedChanges";
import { createMobileStocktakeActions } from "./src/mobileStocktake";
import { HistoryScreen } from "./src/historyScreen";
import { KitchenScreen } from "./src/kitchenScreen";
import { ProductDetailScreen } from "./src/productDetailScreen";
import { useProductWorkflow } from "./src/productWorkflow";
import { releaseRecoveryPhotoSource, retainRecoveryPhotoSource } from "./src/recoveryMedia";
import { type PendingRecoveryUpload } from "./src/receiptIntakeWorkflow";
import { ReceiptIntakeScreen } from "./src/receiptIntakeScreen";
import { createReceiptMediaActions } from "./src/receiptMediaActions";
import { createMobileReceiptWorkflows } from "./src/mobileReceiptWorkflows";
import { createReceiptReviewActions } from "./src/receiptReviewActions";
import { ReceiptReviewScreen } from "./src/receiptReviewScreen";
import { startReceiptRecoveryEvidenceLoad } from "./src/receiptRecoveryEvidence";
import { releaseReceiptSource, retainReceiptSource } from "./src/receiptSource";
import {
  isActiveReceiptDraft,
  replaceDraftForActiveDraft,
  replaceRecoveryPhotosForDraft,
} from "./src/receiptRecoveryState";
import { StocktakeScreen } from "./src/stocktakeScreen";

type Screen = "kitchen" | "intake" | "review" | "history" | "product" | "stocktake";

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

  function householdRuntime(database: SQLite.SQLiteDatabase) {
    return createMobileHouseholdRuntime(database, access, {
      refreshTail: stateRefreshTail,
      sessionGeneration: () => sessionGenerationRef.current,
      sessionTransitioning: () => sessionTransitionRef.current,
      activeSessionId: () => activeSessionIdRef.current,
      activeDraftId: () => activeDraftIdRef.current,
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
      setActiveDraft,
      updateActiveDraft,
      updateRecoveryPhotos: (update) => setRecoveryPhotos(update),
      updateRecoveryUpload: (update) => setRecoveryUpload(update),
      releaseRecoveryPhotoSource,
      setMessage,
      setScreen,
    });
  }

  useEffect(() => {
    let active = true;
    void initializeHouseholdDatabase<SQLite.SQLiteDatabase>({
      openDatabase: openLocalDatabase,
      isActive: () => active,
      recoverInterruptedOperations: (database) => recoverInterruptedOperations(database, access),
      refreshLocal: (database) => householdRuntime(database).refreshLocal(),
      replayQueuedOperations: (database) => householdRuntime(database).replayQueuedOperations(),
      refreshRemote: (database) => householdRuntime(database).refreshRemote(),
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
      synchronize: (database) => householdRuntime(database).synchronizeHouseholdState(),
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

  const household = db ? householdRuntime(db) : null;
  const receiptWorkflows = db && household ? createMobileReceiptWorkflows(db, access, {
    currentSession: () => session,
    currentDraft: () => draft,
    activeSessionIdRef,
    activeDraftIdRef,
    sessionGenerationRef,
    sessionTransitionRef,
    recoveryPhotoCount: () => recoveryPhotos.length,
    setActiveSession,
    setActiveDraft,
    updateActiveDraft,
    updateRecoveryPhotos: (update) => setRecoveryPhotos(update),
    setRecoveryUpload,
    setProductDetail,
    setMatchingLineId,
    setProductSearch,
    setPantry,
    setMessage,
    setScreen: (next) => setScreen(next),
    retainReceiptSource,
    releaseReceiptSource,
    retainRecoveryPhotoSource,
    releaseRecoveryPhotoSource,
    replayThroughOperation: household.replayThroughOperation,
    refreshLocal: household.refreshLocal,
    refreshRemote: household.refreshRemote,
    nextOperationId: operationId,
  }) : null;
  const receiptMediaActions = receiptWorkflows ? createReceiptMediaActions({
    runBusy: withBusy,
    hasDraft: () => Boolean(draft),
    requestCameraPermission: ImagePicker.requestCameraPermissionsAsync,
    chooseImage: () => ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 }),
    takeImage: () => ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 }),
    intake: receiptWorkflows.intake,
  }) : null;
  const receiptReviewActions = receiptWorkflows ? createReceiptReviewActions({
    runBusy: withBusy,
    review: receiptWorkflows.review,
    confirmation: receiptWorkflows.confirmation,
  }) : null;
  const stocktakeActions = db && household ? createMobileStocktakeActions(db, access, {
    runBusy: withBusy,
    currentStocktake: () => stocktake,
    stocktakeInput: () => stocktakeInput,
    replayThroughOperation: household.replayThroughOperation,
    refreshLocal: household.refreshLocal,
    refreshFailed: household.refreshAfterFailedOperation,
    refreshRemote: household.refreshRemote,
    setStocktake,
    setStocktakeInput,
    setScreen: (next) => setScreen(next),
    setMessage,
    setError,
    nextOperationId: operationId,
  }) : null;
  const inventoryActions = db && household ? createMobileInventoryActions(db, access, {
    runBusy: withBusy,
    replayQueuedOperations: household.replayQueuedOperations,
    refreshLocal: household.refreshLocal,
    refreshUnresolved: household.refreshAfterFailedOperation,
    refreshRemote: household.refreshRemote,
    nextOperationId: operationId,
    currentUndoableMovement: () => undoableMovement ?? null,
    clearCorrectionInput: (lotId) => setCorrectionInputs((current) => {
      const next = { ...current };
      delete next[lotId];
      return next;
    }),
    clearExpiryInput: (lotId) => setExpiryInputs((current) => {
      const next = { ...current };
      delete next[lotId];
      return next;
    }),
    setMessage,
  }) : null;
  const queuedChangesActions = db && household ? createMobileQueuedChangesActions(db, access, {
    runBusy: withBusy,
    replayQueuedOperations: household.replayQueuedOperations,
    refreshLocal: household.refreshLocal,
    refreshRemote: household.refreshRemote,
    refreshHouseholdPantry: household.refreshHouseholdPantry,
    synchronizeHouseholdState: household.synchronizeHouseholdState,
    setMessage,
  }) : null;

  if (screen === "stocktake" && stocktake) {
    return <StocktakeScreen
      stocktake={stocktake}
      input={stocktakeInput}
      busy={busy}
      message={message}
      error={error}
      onInputChange={setStocktakeInput}
      onReviewItem={(item, action) => void stocktakeActions?.reviewItem(item, action)}
      onApply={() => void stocktakeActions?.apply()}
      onCancel={() => void stocktakeActions?.cancel()}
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
      onCreateProduct={(line) => receiptReviewActions?.rememberProductIdentity(line)}
      onCreateGenericProduct={(line) => receiptReviewActions?.rememberGenericProductIdentity(line)}
      onMatchProduct={(line, product) => receiptReviewActions?.matchProductIdentity(line, product)}
      onRejectProduct={(line) => receiptReviewActions?.rejectProductIdentity(line)}
      onBarcodeLookup={(line, barcode, barcodeType) => receiptReviewActions
        ? receiptReviewActions.lookupProductBarcode(line, barcode, barcodeType)
        : Promise.resolve()}
      onSearchExternal={(line, query) => receiptReviewActions
        ? receiptReviewActions.searchExternalProducts(line, query)
        : Promise.resolve([])}
      onChooseExternal={(line, product) => receiptReviewActions?.chooseExternalProduct(line, product)}
      onOpenProductDetail={(productId) => openProductDetail(productId, "review")}
      onChooseRecoveryPhoto={() => receiptMediaActions?.chooseRecoveryPhoto()}
      onTakeRecoveryPhoto={() => receiptMediaActions?.takeRecoveryPhoto()}
      onRetryRecoveryUpload={() => recoveryUpload && receiptMediaActions
        ? receiptMediaActions.submitRecoveryUpload(recoveryUpload)
        : Promise.resolve(false)}
      onRefreshRecoveryEvidence={() => receiptReviewActions
        ? receiptReviewActions.refreshRecoveryEvidence()
        : Promise.resolve(false)}
      onAssignRecoveryEvidence={(args) => receiptReviewActions
        ? receiptReviewActions.assignRecoveryEvidence(args)
        : Promise.resolve(false)}
      onRejectRecoveryEvidence={(photo, candidate) => receiptReviewActions
        ? receiptReviewActions.rejectRecoveryEvidence(photo, candidate)
        : Promise.resolve(false)}
      onSaveReviewedAmount={(line, paidMinor) => receiptReviewActions
        ? receiptReviewActions.saveReviewedAmount(line, paidMinor)
        : Promise.resolve()}
      onDecideDuplicate={(action) => receiptReviewActions?.decideDuplicate(action)}
      onRecoverConfirmation={() => receiptReviewActions?.recoverConfirmation()}
      onConfirmPurchase={() => receiptReviewActions?.confirmPurchase()}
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
      onAnalyze={() => receiptMediaActions?.analyzeReceipt()}
      onTakePhoto={() => receiptMediaActions?.takeReceipt()}
      onChooseImage={() => receiptMediaActions?.chooseReceipt()}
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
    onTakeReceipt={() => receiptMediaActions?.takeReceipt()}
    onChooseReceipt={() => receiptMediaActions?.chooseReceipt()}
    onResumeReview={() => receiptReviewActions?.resumeReview()}
    onResumeStocktake={() => setScreen("stocktake")}
    onStartStocktake={() => void stocktakeActions?.start()}
    onDiscardFailedChange={(row) => void queuedChangesActions?.discardFailedQueuedChange(row)}
    onOpenProductDetail={(productId) => openProductDetail(productId, "kitchen")}
    onStockAction={(item, kind, amount) => void inventoryActions?.applyStockAction(item, kind, amount)}
    onMarkOpened={(item) => void inventoryActions?.markLotOpened(item)}
    onExpiryInputChange={(lotId, value) => setExpiryInputs((current) => ({ ...current, [lotId]: value }))}
    onSavePrintedExpiry={(item, date) => void inventoryActions?.savePrintedExpiry(item, date)}
    onAssessFreshness={(item, assessment) => void inventoryActions?.assessLotFreshness(item, assessment)}
    onCorrectionInputChange={(lotId, value) => setCorrectionInputs((current) => ({ ...current, [lotId]: value }))}
    onApplyCorrection={(item, correctedRemaining) => void inventoryActions?.applyStockCorrection(item, correctedRemaining)}
    onUndoLast={() => void inventoryActions?.undoLast()}
    onRetryQueuedChanges={() => void queuedChangesActions?.retryQueuedChanges()}
    onSyncHousehold={() => void queuedChangesActions?.syncHouseholdNow()}
  />;
}
