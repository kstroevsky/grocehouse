import { isManualReceiptSource } from "./src/localDb/receiptSessionSource";
import * as ImagePicker from "expo-image-picker";
import { useEffect, useRef, useState } from "react";
import { AppState, BackHandler } from "react-native";
import type * as SQLite from "expo-sqlite";
import type { AddRecipeShoppingRequest, StocktakePhotoAnalysis } from "@groceries/contracts";
import type { RecipeBatchIngredientOverride, RecipeDefinition, StocktakeSession } from "@groceries/domain";
import {
  analyzeStocktakePhotos,
  closePreparedDish,
  cookRecipeVersion,
  createRecipeShoppingIntents,
  createShoppingIntent,
  eatPreparedDish,
  freezePreparedDish,
  fetchHouseholdMembers,
  fetchHouseholdStatistics,
  fetchPreparedDishes,
  fetchRecurringShoppingSuggestions,
  fetchRecipeVersionGraph,
  fetchRecipes,
  fetchMinimumStockRules,
  fetchShoppingIntents,
  lookupDraftLineBarcode,
  previewRecipeVersion,
  refreshMinimumStockSuggestions,
  removeMinimumStockRule,
  resolveShoppingIntent,
  resolveStocktakePhotoBarcode,
  saveRecipeVersion,
  saveMinimumStockRule,
  ApiRequestError,
  uploadStocktakeObservation,
  type RecipeCookRequest,
  type RecipePreview,
  type RecipeCookInput,
  type RecipeSummary,
  type HouseholdMember,
  type HouseholdStatistics,
  type MinimumStockRule,
  type PreparedDishCloseRequest,
  type PreparedDishEatRequest,
  type PreparedDishFreezeRequest,
  type PreparedDishSummary,
  type RecurringShoppingSuggestion,
  type ShoppingIntent,
  type UsdaFoodCandidate,
} from "./src/api";
import {
  clearHouseholdTransferImportAttempt,
  readHouseholdTransferImportAttempt,
  recoverInterruptedOperations,
  restoreHouseholdTransferPendingOutbox,
  saveHouseholdTransferImportAttempt,
  snapshotHouseholdTransferPendingOutbox,
} from "./src/localDb";
import { openLocalDatabase } from "./src/localDb/database";
import { createMobileHouseholdLifecycle } from "./src/household/mobileHouseholdLifecycle";
import { createMobileHouseholdRuntime } from "./src/household/mobileHouseholdRuntime";
import { useMobileHouseholdState } from "./src/household/mobileHouseholdState";
import {
  clearMobileSession,
  installMobileSession,
  loadMobileSession,
  revokeAndClearMobileSession,
} from "./src/household/mobileSession";
import {
  activateMobileRequestIdentity,
  authenticatedMobileSessionsRequired,
  clearMobileRequestIdentity,
  legacyMobileRequestIdentity,
  mobileRequestAccess,
  subscribeMobileSessionRejected,
  sessionMobileRequestIdentity,
  type MobileRequestIdentity,
} from "./src/household/requestIdentity";
import {
  exportHouseholdTransferArchive,
  importHouseholdTransferArchive,
  type HouseholdTransferImportAttempt,
} from "./src/household/mobileHouseholdTransfer";
import { useMobileActionFeedback } from "./src/ui/mobileActionFeedback";
import { createMobileInventoryActions } from "./src/inventory/mobileInventory";
import { useMobileInventoryUiState } from "./src/inventory/mobileInventoryUiState";
import { createMobileQueuedChangesActions } from "./src/offline/mobileQueuedChanges";
import { createMobileReceiptRuntime } from "./src/receipts/mobileReceiptRuntime";
import { useMobileReceiptState } from "./src/receipts/mobileReceiptState";
import { createMobileStocktakeActions } from "./src/stocktake/mobileStocktake";
import { createStocktakeObservationActions } from "./src/stocktake/stocktakeActions";
import { prepareStocktakeObservationImage } from "./src/stocktake/stocktakeObservationSource";
import { HistoryScreen, StatisticsScreen } from "./src/screens/historyScreen";
import { HouseholdTransferScreen } from "./src/screens/householdTransferScreen";
import { CookScreen, type CookRecipeDraft, type PreparedDishMealDraft } from "./src/screens/cookScreen";
import { KitchenScreen } from "./src/screens/kitchenScreen";
import { ProductDetailScreen } from "./src/screens/productDetailScreen";
import { SessionScreen } from "./src/screens/sessionScreen";
import { useProductWorkflow } from "./src/products/productWorkflow";
import {
  releaseRecoveryPhotoSource,
  retainRecoveryPhotoSource,
  retainedRecoveryPhotoSourceAvailable,
} from "./src/receipts/intake/recoveryMedia";
import { ReceiptIntakeScreen } from "./src/screens/receiptIntakeScreen";
import { ReceiptReviewScreen } from "./src/screens/receiptReviewScreen";
import { useReceiptReviewUiState } from "./src/receipts/review/receiptReviewUiState";
import {
  matchesAcceptedReceiptSource,
  normalizeReceiptImageSource,
  releaseNormalizedReceiptImageSource,
  releaseReceiptSource,
  retainReceiptSource,
  retainedReceiptSourceAvailable,
} from "./src/receipts/intake/receiptSource";
import { StocktakeScreen } from "./src/screens/stocktakeScreen";
import { RestockScreen } from "./src/screens/restockScreen";
import { createShoppingActions } from "./src/shopping/shoppingActions";

type Screen = "kitchen" | "cook" | "intake" | "review" | "history" | "statistics" | "transfer" | "product" | "stocktake" | "restock";

function operationId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function mobileRecipeId(name: string): string {
  return `mobile:${name.trim().slice(0, 193)}`;
}

function isPermanentOperationRequestFailure(error: unknown): boolean {
  return error instanceof ApiRequestError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429;
}

function previewSavedRecipes(recipes: readonly RecipeSummary[]): Promise<RecipePreview[]> {
  return Promise.all(
    recipes.map((recipe) => previewRecipeVersion(recipe.id, recipe.version, recipe.servings)),
  );
}

function sessionErrorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : "Household session failed.";
}

export default function App() {
  const requireAuthenticatedSessions = authenticatedMobileSessionsRequired();
  const [identity, setIdentity] = useState<MobileRequestIdentity | null | undefined>(() => {
    if (requireAuthenticatedSessions) return undefined;
    const legacyIdentity = legacyMobileRequestIdentity();
    activateMobileRequestIdentity(legacyIdentity);
    return legacyIdentity;
  });
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);

  useEffect(() => {
    if (!requireAuthenticatedSessions) return;
    let active = true;
    void loadMobileSession()
      .then((session) => {
        if (!active) return;
        if (!session) {
          setIdentity(null);
          return;
        }
        const nextIdentity = sessionMobileRequestIdentity(session);
        activateMobileRequestIdentity(nextIdentity);
        setIdentity(nextIdentity);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        clearMobileRequestIdentity();
        setSessionError(sessionErrorMessage(reason));
        setIdentity(null);
      });
    return () => {
      active = false;
    };
  }, [requireAuthenticatedSessions]);

  useEffect(() => () => clearMobileRequestIdentity(), []);

  async function connectSession(token: string): Promise<void> {
    if (sessionBusy) return;
    setSessionBusy(true);
    setSessionError(null);
    try {
      const session = await installMobileSession(token);
      const nextIdentity = sessionMobileRequestIdentity(session);
      activateMobileRequestIdentity(nextIdentity);
      setIdentity(nextIdentity);
    } catch (reason) {
      setSessionError(sessionErrorMessage(reason));
    } finally {
      setSessionBusy(false);
    }
  }

  if (identity === undefined || identity === null) {
    return <SessionScreen
      loading={identity === undefined}
      busy={sessionBusy}
      error={sessionError}
      onConnect={(token) => void connectSession(token)}
    />;
  }

  return <HouseholdApp
    identity={identity}
    onLoggedOut={(reason) => {
      setSessionError(reason === null ? null : sessionErrorMessage(reason));
      setIdentity(null);
    }}
  />;
}

function HouseholdApp(props: {
  identity: MobileRequestIdentity;
  onLoggedOut(reason: unknown | null): void;
}) {
  const access = mobileRequestAccess(props.identity);
  const [db, setDb] = useState<SQLite.SQLiteDatabase | null>(null);
  const [screen, setScreen] = useState<Screen>("kitchen");
  const receiptState = useMobileReceiptState();
  const householdState = useMobileHouseholdState();
  const [minimumStockRules, setMinimumStockRules] = useState<MinimumStockRule[]>([]);
  const [shoppingIntents, setShoppingIntents] = useState<ShoppingIntent[]>([]);
  const [recurringShoppingSuggestions, setRecurringShoppingSuggestions] = useState<RecurringShoppingSuggestion[]>([]);
  const [stocktakeInput, setStocktakeInput] = useState("");
  const [stocktakePhotoAnalysis, setStocktakePhotoAnalysis] = useState<{
    sessionId: string;
    analysis: StocktakePhotoAnalysis;
  } | null>(null);
  const [recipes, setRecipes] = useState<RecipeSummary[]>([]);
  const [recipeSuggestions, setRecipeSuggestions] = useState<RecipePreview[]>([]);
  const [preparedDishes, setPreparedDishes] = useState<PreparedDishSummary[]>([]);
  const [householdMembers, setHouseholdMembers] = useState<HouseholdMember[]>([]);
  const [householdStatistics, setHouseholdStatistics] = useState<HouseholdStatistics | null>(null);
  const [householdStatisticsLoading, setHouseholdStatisticsLoading] = useState(false);
  const [householdStatisticsError, setHouseholdStatisticsError] = useState<string | null>(null);
  const [recipePreview, setRecipePreview] = useState<RecipePreview | null>(null);
  const [recipeDefinition, setRecipeDefinition] = useState<RecipeDefinition | null>(null);
  const [nestedRecipeDefinitions, setNestedRecipeDefinitions] = useState<RecipeDefinition[]>([]);
  const cookOperationRef = useRef<{
    recipeId: string;
    recipeVersion: number;
    request: RecipeCookRequest;
  } | null>(null);
  const recipeShoppingOperationRef = useRef<{
    recipeId: string;
    recipeVersion: number;
    request: AddRecipeShoppingRequest;
  } | null>(null);
  const preparedDishOperationRef = useRef<
    | { kind: "eat"; preparationId: string; request: PreparedDishEatRequest }
    | { kind: "close"; preparationId: string; request: PreparedDishCloseRequest }
    | { kind: "freeze"; preparationId: string; request: PreparedDishFreezeRequest }
    | null
  >(null);
  const [transferImportAttempt, setTransferImportAttempt] = useState<HouseholdTransferImportAttempt | null>(null);
  const transferImportAttemptRevisionRef = useRef(0);
  const actionFeedback = useMobileActionFeedback();
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const {
    productDetail,
    productReturnScreen,
    usdaQuery,
    usdaCandidates,
    setUsdaQuery,
    setProductDetail,
    invalidateProductRequests,
    openProductDetail,
    refreshProductPrices,
    refreshProductWebFacts,
    saveManualProductFact,
    searchGenericFood,
    selectGenericFood,
  } = useProductWorkflow<Screen>({
    initialReturnTo: "kitchen",
    runBusy: actionFeedback.runBusy,
    setMessage: actionFeedback.setMessage,
    isReturnTargetCurrent: (returnTo) => screenRef.current === returnTo,
    showProductScreen: () => setScreen("product"),
  });
  const productReturnScreenRef = useRef(productReturnScreen);
  productReturnScreenRef.current = productReturnScreen;
  const invalidateProductRequestsRef = useRef(invalidateProductRequests);
  invalidateProductRequestsRef.current = invalidateProductRequests;
  const receiptReviewUiState = useReceiptReviewUiState(householdState.products, receiptState.draft);
  const inventoryUiState = useMobileInventoryUiState(householdState.movements);
  const shoppingActions = createShoppingActions({
    runBusy: actionFeedback.runBusy,
    operationId,
    fetchRules: fetchMinimumStockRules,
    fetchIntents: fetchShoppingIntents,
    fetchRecurringSuggestions: fetchRecurringShoppingSuggestions,
    createIntent: (productId, request) => createShoppingIntent({ productId, ...request }),
    resolveIntent: resolveShoppingIntent,
    saveRule: saveMinimumStockRule,
    removeRule: removeMinimumStockRule,
    refreshMinimumStock: refreshMinimumStockSuggestions,
    setRules: setMinimumStockRules,
    setIntents: setShoppingIntents,
    setRecurringSuggestions: setRecurringShoppingSuggestions,
    setMessage: actionFeedback.setMessage,
  });
  const appState = useRef(AppState.currentState);
  const householdLifecycleRef = useRef<{
    subscribeForeground(database: SQLite.SQLiteDatabase): () => void;
    shutdown(): Promise<void>;
  } | null>(null);
  const sessionTransitioningRef = useRef(false);
  const [sessionTransitioning, setSessionTransitioning] = useState(false);

  function householdRuntime(database: SQLite.SQLiteDatabase) {
    return createMobileHouseholdRuntime(database, access, {
      refreshTail: householdState.refreshTail,
      sessionGeneration: () => receiptState.sessionGenerationRef.current,
      sessionTransitioning: () => receiptState.sessionTransitionRef.current,
      activeSessionId: () => receiptState.activeSessionIdRef.current,
      activeDraftId: () => receiptState.activeDraftIdRef.current,
      setSchema: householdState.setSchema,
      setPending: householdState.setPending,
      setFailedQueued: householdState.setFailedQueued,
      setFailedOperations: householdState.setFailedOperations,
      setPantry: householdState.setPantry,
      setStocktake: householdState.setStocktake,
      setMovements: householdState.setMovements,
      setPurchases: householdState.setPurchases,
      setPrices: householdState.setPrices,
      setProducts: householdState.setProducts,
      setMatchingMetrics: householdState.setMatchingMetrics,
      setActiveSession: receiptState.setActiveSession,
      setRecoveryUpload: receiptState.setRecoveryUpload,
      setConfirmationNeedsRecovery: receiptState.setConfirmationNeedsRecovery,
      setActiveDraft: receiptState.setActiveDraft,
      updateActiveDraft: receiptState.updateActiveDraft,
      updateRecoveryPhotos: receiptState.updateRecoveryPhotos,
      updateRecoveryUpload: receiptState.updateRecoveryUpload,
      receiptSourceAvailable: retainedReceiptSourceAvailable,
      recoveryPhotoSourceAvailable: retainedRecoveryPhotoSourceAvailable,
      releaseReceiptSource,
      releaseRecoveryPhotoSource,
      setMessage: actionFeedback.setMessage,
      setScreen,
    });
  }

  const householdLifecycle = createMobileHouseholdLifecycle({
    openDatabase: openLocalDatabase,
    recoverInterruptedOperations: (database: SQLite.SQLiteDatabase) => recoverInterruptedOperations(database, access),
    createRuntime: householdRuntime,
    appState: AppState,
    appStateRef: appState,
    activeState: "active",
    closeDatabase: (database: SQLite.SQLiteDatabase) => database.closeAsync(),
    onDatabase: setDb,
    onError: actionFeedback.reportError,
  });

  async function endAuthenticatedSession(reason: unknown | null, revoke: boolean): Promise<void> {
    if (props.identity.kind !== "session" || sessionTransitioningRef.current) return;
    sessionTransitioningRef.current = true;
    setSessionTransitioning(true);
    let transitionReason = reason;
    const householdLifecycle = householdLifecycleRef.current;
    householdLifecycleRef.current = null;
    await householdLifecycle?.shutdown();
    setDb(null);
    try {
      if (revoke) await revokeAndClearMobileSession(props.identity.session);
      else await clearMobileSession();
    } catch (error) {
      if (transitionReason === null) transitionReason = error;
    }
    clearMobileRequestIdentity(props.identity);
    props.onLoggedOut(transitionReason);
  }

  useEffect(() => {
    if (props.identity.kind !== "session") return;
    return subscribeMobileSessionRejected((identity, reason) => {
      if (identity !== props.identity) return;
      void endAuthenticatedSession(reason, false);
    });
  }, [props.identity]);

  useEffect(() => {
    householdLifecycleRef.current = householdLifecycle;
    const cleanup = householdLifecycle.initialize();
    return () => {
      cleanup();
      if (householdLifecycleRef.current === householdLifecycle) {
        householdLifecycleRef.current = null;
        void householdLifecycle.shutdown();
      }
    };
  }, []);

  useEffect(() => {
    if (!db) return;
    let active = true;
    const revision = transferImportAttemptRevisionRef.current;
    void readHouseholdTransferImportAttempt(db, access)
      .then((attempt) => {
        if (active && revision === transferImportAttemptRevisionRef.current) {
          setTransferImportAttempt(attempt);
        }
      })
      .catch((error: unknown) => {
        if (active) actionFeedback.reportError(error);
      });
    return () => {
      active = false;
    };
  }, [db, access]);

  useEffect(() => {
    if (!db) return;
    return householdLifecycleRef.current?.subscribeForeground(db);
  }, [db]);

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      const currentScreen = screenRef.current;
      if (currentScreen === "kitchen") return false;
      if (currentScreen === "product") {
        invalidateProductRequestsRef.current();
        setScreen(productReturnScreenRef.current);
      } else {
        setScreen("kitchen");
      }
      return true;
    });
    return () => subscription.remove();
  }, []);

  async function logOut(): Promise<void> {
    await endAuthenticatedSession(null, true);
  }

  const household = db ? householdRuntime(db) : null;
  const receiptRuntime = createMobileReceiptRuntime(db, access, household, {
    currentSession: () => receiptState.session,
    currentDraft: () => receiptState.draft,
    isIntakeCurrent: () => screenRef.current === "intake",
    activeSessionIdRef: receiptState.activeSessionIdRef,
    activeDraftIdRef: receiptState.activeDraftIdRef,
    sessionGenerationRef: receiptState.sessionGenerationRef,
    sessionTransitionRef: receiptState.sessionTransitionRef,
    recoveryPhotoCount: () => receiptState.recoveryPhotos.length,
    setActiveSession: receiptState.setActiveSession,
    setActiveDraft: receiptState.setActiveDraft,
    updateActiveDraft: receiptState.updateActiveDraft,
    updateRecoveryPhotos: receiptState.updateRecoveryPhotos,
    setRecoveryUpload: receiptState.setRecoveryUpload,
    setProductDetail,
    setMatchingLineId: receiptReviewUiState.setMatchingLineId,
    setProductSearch: receiptReviewUiState.setProductSearch,
    setPantry: householdState.setPantry,
    setMessage: actionFeedback.setMessage,
    setScreen: (next) => setScreen(next),
    matchesAcceptedReceiptSource,
    normalizeReceiptImage: normalizeReceiptImageSource,
    releaseNormalizedReceiptImage: releaseNormalizedReceiptImageSource,
    retainReceiptSource,
    releaseReceiptSource,
    retainRecoveryPhotoSource,
    releaseRecoveryPhotoSource,
    nextOperationId: operationId,
    runBusy: actionFeedback.runBusy,
    reportError: actionFeedback.reportError,
  }, {
    requestCameraPermission: ImagePicker.requestCameraPermissionsAsync,
    chooseImage: () => ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 }),
    takeImage: () => ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 }),
  });
  const receiptMediaActions = receiptRuntime.mediaActions;
  const receiptReviewActions = receiptRuntime.reviewActions;
  const receiptSourceAvailable = receiptState.session
    ? !isManualReceiptSource(receiptState.session.source_uri) && retainedReceiptSourceAvailable(receiptState.session.source_uri)
    : true;

  useEffect(() => {
    return receiptRuntime.loadRecoveryEvidence({
      reviewVisible: screen === "review",
      sessionId: receiptState.session?.id,
      sessionDraftId: receiptState.session?.server_draft_id,
      draftId: receiptState.draft?.id,
    });
  }, [
    screen,
    receiptState.draft?.id,
    receiptState.session?.id,
    receiptState.session?.server_draft_id,
  ]);
  const stocktakeActions = db && household ? createMobileStocktakeActions(db, access, {
    runBusy: actionFeedback.runBusy,
    currentStocktake: () => householdState.stocktake,
    stocktakeInput: () => stocktakeInput,
    replayThroughOperation: household.replayThroughOperation,
    refreshLocal: household.refreshLocal,
    refreshFailed: household.refreshAfterFailedOperation,
    refreshRemote: household.refreshRemote,
    setStocktake: householdState.setStocktake,
    setStocktakeInput,
    setScreen: (next) => setScreen(next),
    setMessage: actionFeedback.setMessage,
    setError: actionFeedback.setError,
    nextOperationId: operationId,
  }) : null;
  const stocktakeObservationActions = createStocktakeObservationActions({
    runBusy: actionFeedback.runBusy,
    currentStocktake: () => householdState.stocktake,
    requestCameraPermission: ImagePicker.requestCameraPermissionsAsync,
    chooseImage: () => ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 }),
    takeImage: () => ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 }),
    prepareObservationImage: prepareStocktakeObservationImage,
    uploadObservation: uploadStocktakeObservation,
    nextObservationId: operationId,
    setStocktake: (stocktake) => {
      setStocktakePhotoAnalysis(null);
      householdState.setStocktake(stocktake);
    },
    setMessage: actionFeedback.setMessage,
    reanalyzeStocktakePhotos: analyzeStocktakePhotosFor,
  });
  const inventoryActions = db && household ? createMobileInventoryActions(db, access, {
    runBusy: actionFeedback.runBusy,
    replayQueuedOperations: household.replayQueuedOperations,
    refreshLocal: household.refreshLocal,
    refreshUnresolved: household.refreshAfterFailedOperation,
    refreshRemote: household.refreshRemote,
    nextOperationId: operationId,
    currentUndoableMovement: () => inventoryUiState.undoableMovement,
    clearCorrectionInput: inventoryUiState.clearCorrectionInput,
    clearExpiryInput: inventoryUiState.clearExpiryInput,
    setMessage: actionFeedback.setMessage,
  }) : null;
  const queuedChangesActions = db && household ? createMobileQueuedChangesActions(db, access, {
    runBusy: actionFeedback.runBusy,
    replayQueuedOperations: household.replayQueuedOperations,
    refreshLocal: household.refreshLocal,
    refreshRemote: household.refreshRemote,
    refreshHouseholdPantry: household.refreshHouseholdPantry,
    releaseReceiptSource,
    releaseRecoveryPhotoSource,
    synchronizeHouseholdState: household.synchronizeHouseholdState,
    nextOperationId: operationId,
    setMessage: actionFeedback.setMessage,
  }) : null;

  async function analyzeStocktakePhotosFor(stocktake: StocktakeSession): Promise<void> {
    setStocktakePhotoAnalysis(null);
    const analysis = await analyzeStocktakePhotos(stocktake.id);
    setStocktakePhotoAnalysis({ sessionId: stocktake.id, analysis });
    actionFeedback.setMessage(
      `Photo analysis found ${analysis.proposals.length} proposal${analysis.proposals.length === 1 ? "" : "s"}.`,
    );
  }

  function analyzeActiveStocktakePhotos(): void {
    const stocktake = householdState.stocktake;
    if (!stocktake || (stocktake.observations?.length ?? 0) === 0) return;
    void actionFeedback.runBusy(() => analyzeStocktakePhotosFor(stocktake));
  }

  function resolveActiveStocktakeBarcode(
    requestId: string,
    proposalId: string,
    barcode: string,
    barcodeType?: "upc_e",
  ): void {
    const stocktake = householdState.stocktake;
    const currentAnalysis = stocktakePhotoAnalysis;
    if (!stocktake || currentAnalysis?.sessionId !== stocktake.id) return;
    void actionFeedback.runBusy(async () => {
      const analysis = await resolveStocktakePhotoBarcode({
        sessionId: stocktake.id,
        analysis: currentAnalysis.analysis,
        requestId,
        proposalId,
        barcode,
        ...(barcodeType ? { barcodeType } : {}),
      });
      setStocktakePhotoAnalysis({ sessionId: stocktake.id, analysis });
      actionFeedback.setMessage(`Barcode ${barcode} linked to the stocktake photo proposal.`);
    });
  }

  function openCookScreen(): void {
    setScreen("cook");
    setRecipeSuggestions([]);
    void actionFeedback.runBusy(async () => {
      const [nextRecipes, nextPreparedDishes, nextHouseholdMembers] = await Promise.all([
        fetchRecipes(),
        fetchPreparedDishes(),
        fetchHouseholdMembers(),
      ]);
      setRecipes(nextRecipes);
      setPreparedDishes(nextPreparedDishes);
      setHouseholdMembers(nextHouseholdMembers);
      preparedDishOperationRef.current = null;
      setRecipeSuggestions(await previewSavedRecipes(nextRecipes));
    });
  }

  function openHistoryScreen(): void {
    setScreen("history");
  }

  function openStatisticsScreen(): void {
    setScreen("statistics");
    setHouseholdStatisticsLoading(true);
    setHouseholdStatisticsError(null);
    void fetchHouseholdStatistics()
      .then((statistics) => setHouseholdStatistics(statistics))
      .catch((error: unknown) => {
        setHouseholdStatisticsError(error instanceof Error ? error.message : "Statistics refresh failed");
      })
      .finally(() => setHouseholdStatisticsLoading(false));
  }

  function exportHouseholdArchive(): void {
    void actionFeedback.runBusy(async () => {
      if (!db) throw new Error("Local database is still starting");
      const pendingOperations = await snapshotHouseholdTransferPendingOutbox(db, access);
      const result = await exportHouseholdTransferArchive(pendingOperations);
      if (!result) return;
      actionFeedback.setMessage(`Saved ${result.fileName} · ${result.sizeBytes} bytes.`);
    });
  }

  function importHouseholdArchive(): void {
    void actionFeedback.runBusy(async () => {
      if (!db) throw new Error("Local database is still starting");
      const result = await importHouseholdTransferArchive(
        transferImportAttempt,
        async (attempt) => {
          transferImportAttemptRevisionRef.current += 1;
          if (attempt) await saveHouseholdTransferImportAttempt(db, access, attempt);
          else await clearHouseholdTransferImportAttempt(db, access);
          setTransferImportAttempt(attempt);
        },
        async (pendingState) => {
          await restoreHouseholdTransferPendingOutbox(db, access, pendingState);
        },
      );
      if (!result) return;
      const success = `Imported ${result.insertedRecords} new records · ${result.existingRecords} already present.`;
      if (!household) {
        actionFeedback.setMessage(success);
        return;
      }
      try {
        await household.refreshLocal();
        await household.refreshRemote();
        actionFeedback.setMessage(success);
      } catch {
        actionFeedback.setMessage(`${success} Use Sync household to refresh this device.`);
      }
    });
  }

  function previewSavedRecipe(recipe: RecipeSummary, overrides?: RecipeBatchIngredientOverride[]): void {
    cookOperationRef.current = null;
    recipeShoppingOperationRef.current = null;
    void actionFeedback.runBusy(async () => {
      const [definitions, preview] = await Promise.all([
        fetchRecipeVersionGraph(recipe.id, recipe.version),
        overrides
          ? previewRecipeVersion(recipe.id, recipe.version, recipe.servings, overrides)
          : previewRecipeVersion(recipe.id, recipe.version, recipe.servings),
      ]);
      setRecipeDefinition(definitions[0] ?? null);
      setNestedRecipeDefinitions(definitions.slice(1));
      setRecipePreview(preview);
      if (!overrides) {
        setRecipeSuggestions((current) => current.map((suggestion) =>
          suggestion.recipe.id === preview.recipe.id && suggestion.recipe.version === preview.recipe.version
            ? preview
            : suggestion
        ));
      }
    });
  }

  function savePantryRecipe(draft: CookRecipeDraft): void {
    cookOperationRef.current = null;
    recipeShoppingOperationRef.current = null;
    void actionFeedback.runBusy(async () => {
      const recipeId = mobileRecipeId(draft.name);
      const currentVersion = recipes.find((recipe) => recipe.id === recipeId)?.version ?? 0;
      const recipe: RecipeDefinition = {
        id: recipeId,
        version: currentVersion + 1,
        name: draft.name,
        servings: draft.servings,
        ingredients: draft.ingredients.map((ingredient, index) => ({
          id: `ingredient-${index + 1}`,
          kind: "product" as const,
          productId: ingredient.productId,
          quantity: { value: ingredient.quantity, unit: ingredient.unit },
          ...(ingredient.substitutions?.length
            ? {
                substitutions: ingredient.substitutions.map((substitution, substitutionIndex) => ({
                  id: `substitution-${index + 1}-${substitutionIndex + 1}`,
                  productId: substitution.productId,
                  quantity: { value: substitution.quantity, unit: substitution.unit },
                  status: "estimated" as const,
                  provenance: { kind: "recipe_author" },
                })),
              }
            : {}),
        })),
      };
      const saved = await saveRecipeVersion(recipe);
      const [nextRecipes, preview] = await Promise.all([
        fetchRecipes(),
        previewRecipeVersion(saved.recipe.id, saved.recipe.version, saved.recipe.servings),
      ]);
      setRecipes(nextRecipes);
      setRecipeDefinition(saved.recipe);
      setNestedRecipeDefinitions([]);
      cookOperationRef.current = null;
      setRecipePreview(preview);
      let suggestionsRefreshed = true;
      try {
        setRecipeSuggestions(await previewSavedRecipes(nextRecipes));
      } catch {
        setRecipeSuggestions([]);
        suggestionsRefreshed = false;
      }
      actionFeedback.setMessage(
        `Saved ${saved.recipe.name}.${suggestionsRefreshed ? "" : " Recipe suggestions need refresh."}`,
      );
    });
  }

  function cookPreviewedRecipe(
    preview: RecipePreview,
    inputs: RecipeCookInput[],
    overrides?: RecipeBatchIngredientOverride[],
  ): void {
    void actionFeedback.runBusy(async () => {
      if (!household) throw new Error("Kitchen data is still loading.");
      const output = {
        displayName: preview.recipe.name,
        quantity: preview.servings,
        unit: "piece" as const,
      };
      const attempt = cookOperationRef.current ?? {
        recipeId: preview.recipe.id,
        recipeVersion: preview.recipe.version,
        request: {
          operationId: operationId("recipe-cook"),
          servings: preview.servings,
          ...(overrides ? { overrides } : {}),
          inputs,
          output,
        },
      };
      cookOperationRef.current = attempt;

      try {
        await cookRecipeVersion(attempt.recipeId, attempt.recipeVersion, attempt.request);
      } catch (error) {
        if (isPermanentOperationRequestFailure(error)) cookOperationRef.current = null;
        throw error;
      }
      await household.refreshRemote();
      const [nextPreview, nextPreparedDishes] = await Promise.all([
        previewRecipeVersion(
          attempt.recipeId,
          attempt.recipeVersion,
          attempt.request.servings,
        ),
        fetchPreparedDishes(),
      ]);
      recipeShoppingOperationRef.current = null;
      setRecipePreview(nextPreview);
      setPreparedDishes(nextPreparedDishes);
      cookOperationRef.current = null;
      preparedDishOperationRef.current = null;
      let suggestionsRefreshed = true;
      try {
        setRecipeSuggestions(await previewSavedRecipes(recipes));
      } catch {
        setRecipeSuggestions([]);
        suggestionsRefreshed = false;
      }
      actionFeedback.setMessage(
        `Cooked ${preview.recipe.name}.${suggestionsRefreshed ? "" : " Recipe suggestions need refresh."}`,
      );
    });
  }

  function addPreviewedRecipeToShopping(
    preview: RecipePreview,
    overrides?: RecipeBatchIngredientOverride[],
  ): void {
    void actionFeedback.runBusy(async () => {
      const attempt = recipeShoppingOperationRef.current ?? {
        recipeId: preview.recipe.id,
        recipeVersion: preview.recipe.version,
        request: {
          operationId: operationId("recipe-shopping"),
          servings: preview.servings,
          ...(overrides ? { overrides } : {}),
        },
      };
      recipeShoppingOperationRef.current = attempt;

      try {
        await createRecipeShoppingIntents(attempt.recipeId, attempt.recipeVersion, attempt.request);
      } catch (error) {
        if (isPermanentOperationRequestFailure(error)) recipeShoppingOperationRef.current = null;
        throw error;
      }
      setShoppingIntents(await fetchShoppingIntents());
      recipeShoppingOperationRef.current = null;
      actionFeedback.setMessage(`Added missing ingredients from ${preview.recipe.name} to Shopping.`);
    });
  }

  function recordPreparedDishMeal(
    dish: PreparedDishSummary,
    quantity: number,
    meal: PreparedDishMealDraft,
  ): void {
    void actionFeedback.runBusy(async () => {
      if (!household) throw new Error("Kitchen data is still loading.");
      const retained = preparedDishOperationRef.current;
      const request = retained?.kind === "eat"
        && retained.preparationId === dish.preparationId
        && retained.request.expectedRemaining === dish.remaining
        && retained.request.quantity === quantity
        && retained.request.unit === dish.unit
        && retained.request.memberId === meal.memberId
        && retained.request.eventAt === meal.eventAt
        ? retained.request
        : {
          operationId: operationId("prepared-dish-eat"),
          expectedRemaining: dish.remaining,
          quantity,
          unit: dish.unit,
          ...(meal.memberId ? { memberId: meal.memberId } : {}),
          ...(meal.eventAt ? { eventAt: meal.eventAt } : {}),
        };
      preparedDishOperationRef.current = { kind: "eat", preparationId: dish.preparationId, request };

      await eatPreparedDish(dish.preparationId, request);
      await household.refreshRemote();
      setPreparedDishes(await fetchPreparedDishes());
      preparedDishOperationRef.current = null;
      let suggestionsRefreshed = true;
      try {
        setRecipeSuggestions(await previewSavedRecipes(recipes));
      } catch {
        setRecipeSuggestions([]);
        suggestionsRefreshed = false;
      }
      actionFeedback.setMessage(
        `Recorded ${quantity} ${dish.unit} eaten from ${dish.outputProductName}.${suggestionsRefreshed ? "" : " Recipe suggestions need refresh."}`,
      );
    });
  }

  function closeActivePreparedDish(dish: PreparedDishSummary): void {
    void actionFeedback.runBusy(async () => {
      if (!household) throw new Error("Kitchen data is still loading.");
      const retained = preparedDishOperationRef.current;
      const request = retained?.kind === "close"
        && retained.preparationId === dish.preparationId
        && retained.request.expectedRemaining === dish.remaining
        ? retained.request
        : {
          operationId: operationId("prepared-dish-close"),
          expectedRemaining: dish.remaining,
        };
      preparedDishOperationRef.current = { kind: "close", preparationId: dish.preparationId, request };

      await closePreparedDish(dish.preparationId, request);
      await household.refreshRemote();
      setPreparedDishes(await fetchPreparedDishes());
      preparedDishOperationRef.current = null;
      let suggestionsRefreshed = true;
      try {
        setRecipeSuggestions(await previewSavedRecipes(recipes));
      } catch {
        setRecipeSuggestions([]);
        suggestionsRefreshed = false;
      }
      actionFeedback.setMessage(
        `Closed ${dish.outputProductName} and discarded the remainder.${suggestionsRefreshed ? "" : " Recipe suggestions need refresh."}`,
      );
    });
  }

  function freezeActivePreparedDish(dish: PreparedDishSummary): void {
    void actionFeedback.runBusy(async () => {
      if (!household) throw new Error("Kitchen data is still loading.");
      const retained = preparedDishOperationRef.current;
      const request = retained?.kind === "freeze"
        && retained.preparationId === dish.preparationId
        && retained.request.expectedRemaining === dish.remaining
        ? retained.request
        : {
          operationId: operationId("prepared-dish-freeze"),
          expectedRemaining: dish.remaining,
        };
      preparedDishOperationRef.current = { kind: "freeze", preparationId: dish.preparationId, request };

      await freezePreparedDish(dish.preparationId, request);
      await household.refreshRemote();
      setPreparedDishes(await fetchPreparedDishes());
      preparedDishOperationRef.current = null;
      actionFeedback.setMessage(`Moved ${dish.outputProductName} to the freezer.`);
    });
  }

  if (screen === "cook") {
    return <CookScreen
      pantry={householdState.pantry}
      movements={householdState.movements}
      recipes={recipes}
      recipeSuggestions={recipeSuggestions}
      preparedDishes={preparedDishes}
      householdMembers={householdMembers}
      currentMemberId={access.memberId}
      preview={recipePreview}
      recipeDefinition={recipeDefinition}
      nestedRecipeDefinitions={nestedRecipeDefinitions}
      selectedRecipeId={recipePreview?.recipe.id ?? null}
      busy={actionFeedback.busy}
      message={actionFeedback.message}
      error={actionFeedback.error}
      onSaveRecipe={savePantryRecipe}
      onPreviewRecipe={previewSavedRecipe}
      onAddMissingToShopping={addPreviewedRecipeToShopping}
      onCookRecipe={cookPreviewedRecipe}
      onReviewedIngredientAmountsChange={() => {
        cookOperationRef.current = null;
        recipeShoppingOperationRef.current = null;
      }}
      onEatPreparedDish={recordPreparedDishMeal}
      onClosePreparedDish={closeActivePreparedDish}
      onFreezePreparedDish={freezeActivePreparedDish}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "stocktake" && householdState.stocktake) {
    return <StocktakeScreen
      stocktake={householdState.stocktake}
      analysis={stocktakePhotoAnalysis?.sessionId === householdState.stocktake.id
        ? stocktakePhotoAnalysis.analysis
        : null}
      openableLotIds={inventoryActions
        ? householdState.pantry.filter((item) => !item.openedAt).map((item) => item.lotId)
        : []}
      input={stocktakeInput}
      busy={actionFeedback.busy}
      message={actionFeedback.message}
      error={actionFeedback.error}
      onInputChange={setStocktakeInput}
      onReviewItem={(item, action, countedRemaining) => void stocktakeActions?.reviewItem(item, action, countedRemaining)}
      onMarkOpened={(item) => {
        const pantryItem = householdState.pantry.find((candidate) => candidate.lotId === item.lotId);
        if (pantryItem) void inventoryActions?.markLotOpened(pantryItem);
      }}
      onOpenProductDetail={(productId) => void openProductDetail(productId, "stocktake")}
      onAnalyzePhotos={analyzeActiveStocktakePhotos}
      onResolveBarcode={resolveActiveStocktakeBarcode}
      onChooseObservation={(viewType) => void stocktakeObservationActions.chooseObservation(viewType)}
      onTakeObservation={(viewType) => void stocktakeObservationActions.takeObservation(viewType)}
      onApply={() => void stocktakeActions?.apply()}
      onCancel={() => void stocktakeActions?.cancel()}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "product" && productDetail) {
    return <ProductDetailScreen
      key={productDetail.product.id}
      detail={productDetail}
      busy={actionFeedback.busy}
      usdaQuery={usdaQuery}
      usdaCandidates={usdaCandidates}
      message={actionFeedback.message}
      error={actionFeedback.error}
      onRefreshPrices={refreshProductPrices}
      onRefreshWebFacts={refreshProductWebFacts}
      onSaveManualField={(field) => void saveManualProductFact(field)}
      onUsdaQueryChange={setUsdaQuery}
      onSearchGenericFood={searchGenericFood}
      onSelectGenericFood={selectGenericFood}
      onBack={() => {
        invalidateProductRequests();
        setScreen(productReturnScreen);
      }}
    />;
  }

  if (screen === "review" && receiptState.draft && receiptState.session) {
    return <ReceiptReviewScreen
      draft={receiptState.draft}
      sourceUri={receiptState.session.source_uri}
      sourceAvailable={receiptSourceAvailable}
      busy={actionFeedback.busy}
      error={actionFeedback.error}
      productOptions={receiptReviewUiState.productOptions}
      showProductMatching={receiptReviewUiState.showProductMatching}
      matchingLineId={receiptReviewUiState.matchingLineId}
      productSearch={receiptReviewUiState.productSearch}
      productDetail={productDetail}
      recoveryPhotos={receiptState.recoveryPhotos}
      recoveryUpload={receiptState.recoveryUpload}
      confirmationNeedsRecovery={receiptState.confirmationNeedsRecovery}
      onToggleProductMatching={receiptReviewUiState.toggleProductMatching}
      onProductSearchChange={receiptReviewUiState.setProductSearch}
      onToggleMatch={(line) => receiptReviewUiState.toggleMatch(line.id)}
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
      onImportExternalForRecovery={(product) => receiptReviewActions
        ? receiptReviewActions.importExternalProductForRecovery(product)
        : Promise.resolve(null)}
      onOpenProductDetail={(productId) => openProductDetail(productId, "review")}
      onChooseRecoveryPhoto={() => receiptMediaActions?.chooseRecoveryPhoto()}
      onTakeRecoveryPhoto={() => receiptMediaActions?.takeRecoveryPhoto()}
      onRetryRecoveryUpload={() => receiptState.recoveryUpload && receiptMediaActions
        ? receiptMediaActions.submitRecoveryUpload(receiptState.recoveryUpload)
        : Promise.resolve(false)}
      onRefreshRecoveryEvidence={() => receiptReviewActions
        ? receiptReviewActions.refreshRecoveryEvidence()
        : Promise.resolve(false)}
      onRetryRecoveryDetection={(photo) => receiptReviewActions
        ? receiptReviewActions.retryRecoveryPhotoDetection(photo)
        : Promise.resolve(false)}
      onAssignRecoveryEvidence={(args) => receiptReviewActions
        ? receiptReviewActions.assignRecoveryEvidence(args)
        : Promise.resolve(false)}
      onRejectRecoveryEvidence={(photo, candidate) => receiptReviewActions
        ? receiptReviewActions.rejectRecoveryEvidence(photo, candidate)
        : Promise.resolve(false)}
      onSaveReviewedAmount={(line, paidMinor, textEntryCharacters) => receiptReviewActions
        ? receiptReviewActions.saveReviewedAmount(line, paidMinor, textEntryCharacters)
        : Promise.resolve()}
      onSaveReviewedQuantity={(line, correction, reviewRevision) => receiptReviewActions
        ? receiptReviewActions.saveReviewedQuantity(line, correction, reviewRevision)
        : Promise.resolve(false)}
      onSavePrintedTotal={(printedTotalMinor, textEntryCharacters) => receiptReviewActions
        ? receiptReviewActions.savePrintedTotal(printedTotalMinor, textEntryCharacters)
        : Promise.resolve()}
      onDecideDuplicate={(action) => receiptReviewActions?.decideDuplicate(action)}
      onRecoverConfirmation={() => receiptReviewActions?.recoverConfirmation()}
      onConfirmPurchase={() => receiptReviewActions?.confirmPurchase()}
      onRestoreSource={() => receiptMediaActions?.chooseReceiptReplacement()}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "intake") {
    return <ReceiptIntakeScreen
      session={receiptState.session}
      sourceAvailable={receiptSourceAvailable}
      busy={actionFeedback.busy}
      databaseReady={Boolean(db)}
      message={actionFeedback.message}
      error={actionFeedback.error}
      onAnalyze={() => receiptMediaActions?.analyzeReceipt()}
      onSubmitManual={(evidence) => receiptMediaActions?.submitManualPurchase(evidence)}
      onCheckManualRecovery={() => receiptMediaActions?.checkManualRecovery() ?? Promise.resolve(false)}
      onRetryManual={() => receiptState.session?.server_draft_id ? receiptReviewActions?.resumeReview() : receiptMediaActions?.retryManualPurchase()}
      onTakePhoto={() => receiptMediaActions?.takeReceipt()}
      onChooseImage={() => receiptMediaActions?.chooseReceipt()}
      onRestoreSource={() => receiptMediaActions?.chooseReceiptReplacement()}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "history") {
    return <HistoryScreen
      matchingMetrics={null}
      purchases={householdState.purchases}
      prices={householdState.prices}
      movements={householdState.movements}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "statistics") {
    return <StatisticsScreen
      statistics={householdStatistics}
      statisticsLoading={householdStatisticsLoading}
      statisticsError={householdStatisticsError}
      currentMemberId={access.memberId}
      pantry={householdState.pantry}
      matchingMetrics={householdState.matchingMetrics}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "transfer") {
    return <HouseholdTransferScreen
      busy={actionFeedback.busy}
      message={actionFeedback.message}
      error={actionFeedback.error}
      resumeImportAvailable={Boolean(transferImportAttempt)}
      onExport={exportHouseholdArchive}
      onImport={importHouseholdArchive}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "restock") {
    return <RestockScreen
      pantry={householdState.pantry}
      products={householdState.products}
      rules={minimumStockRules}
      intents={shoppingIntents}
      recurringSuggestions={recurringShoppingSuggestions}
      busy={actionFeedback.busy}
      message={actionFeedback.message}
      error={actionFeedback.error}
      onAddProduct={(productId) => void shoppingActions.add(productId)}
      onResolve={(intentId, resolution) => void shoppingActions.resolve(intentId, resolution)}
      onSave={(productId, unit, minimum, target) => void shoppingActions.save(productId, unit, minimum, target)}
      onRemove={(productId) => void shoppingActions.remove(productId)}
      onRefresh={() => void shoppingActions.refresh()}
      onBack={() => setScreen("kitchen")}
    />;
  }

  return <KitchenScreen
    databaseReady={Boolean(db)}
    busy={actionFeedback.busy || sessionTransitioning}
    session={receiptState.session}
    stocktake={householdState.stocktake}
    failedOperations={householdState.failedOperations}
    message={actionFeedback.message}
    error={actionFeedback.error}
    pantry={householdState.pantry}
    correctionInputs={inventoryUiState.correctionInputs}
    expiryInputs={inventoryUiState.expiryInputs}
    canUndo={Boolean(inventoryUiState.undoableMovement)}
    pending={householdState.pending}
    failedQueued={householdState.failedQueued}
    schema={householdState.schema}
    onShowHistory={openHistoryScreen}
    onShowStatistics={openStatisticsScreen}
    onShowTransfer={() => setScreen("transfer")}
    onLogOut={props.identity.kind === "session" ? () => void logOut() : undefined}
    onShowCook={openCookScreen}
    onShowRestock={() => {
      setScreen("restock");
      void shoppingActions.load();
    }}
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
    onExpiryInputChange={inventoryUiState.updateExpiryInput}
    onSavePrintedExpiry={(item, date) => void inventoryActions?.savePrintedExpiry(item, date)}
    onAssessFreshness={(item, assessment) => void inventoryActions?.assessLotFreshness(item, assessment)}
    onCorrectionInputChange={inventoryUiState.updateCorrectionInput}
    onApplyCorrection={(item, correctedRemaining) => void inventoryActions?.applyStockCorrection(item, correctedRemaining)}
    onUndoLast={() => void inventoryActions?.undoLast()}
    onRetryQueuedChanges={() => void queuedChangesActions?.retryQueuedChanges()}
    onSyncHousehold={() => void queuedChangesActions?.syncHouseholdNow()}
  />;
}
