import { isManualReceiptSource } from "./src/localDb/receiptSessionSource";
import * as ImagePicker from "expo-image-picker";
import { useEffect, useRef, useState } from "react";
import { AppState, BackHandler, Platform } from "react-native";
import type * as SQLite from "expo-sqlite";
import { receiptOriginalDigest } from "@groceries/contracts";
import type { AddStocktakeFoundItemRequest, ShoppingCommand, PreparationCommand, StocktakePhotoAnalysis } from "@groceries/contracts";
import type { RecipeBatchIngredientOverride, RecipeDefinition, StocktakeSession, Unit } from "@groceries/domain";
import {
  addStocktakeFoundItem,
  analyzeStocktakePhotos,
  ApiRequestError,
  ApiRequestTimeoutError,
  createManualProduct,
  importOpenFoodFactsProduct,
  searchOpenFoodFactsProducts,
  fetchHouseholdMembers,
  fetchHouseholdStatistics,
  fetchLotMovements,
  fetchOlderMovements,
  fetchPurchaseHistoryPage,
  fetchPriceHistoryPage,
  fetchOlderPrices,
  fetchShoppingIntents,
  fetchPreparedDish,
  fetchPreparedDishes,
  fetchCompletedPreparedDishPage,
  fetchRecipeVersion,
  fetchRecipeVersions,
  fetchRecipeVersionGraph,
  fetchRecipes,
  lookupDraftLineBarcode,
  linkStocktakeFoundItem,
  previewRecipeVersion,
  resolveStocktakePhotoBarcode,
  removeStocktakeFoundItem,
  renameStocktakeFoundItem,
  relocateStocktakeFoundItem,
  updateStocktakeFoundItem,
  saveRecipeVersion,
  uploadStocktakeObservation,
  type RecipePreview,
  type RecipeCookInput,
  type RecipeSummary,
  type HouseholdMember,
  type HouseholdStatistics,
  type MinimumStockRule,
  type MovementItem,
  type PantryItem,
  type PurchaseItem,
  type PreparedDishDetail,
  type PreparedDishSummary,
  type RecurringShoppingSuggestion,
  type ShoppingIntent,
  type UsdaFoodCandidate,
} from "./src/api";
import {
  activeReceiptSession,
  clearHouseholdTransferImportAttempt,
  enqueueOperation,
  outboxOperation,
  readHouseholdTransferExportAttempt,
  readHouseholdTransferImportAttempt,
  recoverInterruptedOperations,
  restoreHouseholdTransferPendingOutbox,
  saveHouseholdTransferExportAttempt,
  saveHouseholdTransferImportAttempt,
  snapshotHouseholdTransferPendingOutbox,
  unresolvedOutbox,
} from "./src/localDb";
import { openLocalDatabase } from "./src/localDb/database";
import type { OutboxRow } from "./src/localDb/outboxStore";
import { createMobileHouseholdLifecycle } from "./src/household/mobileHouseholdLifecycle";
import { createMobileHouseholdRuntime } from "./src/household/mobileHouseholdRuntime";
import { useMobileHouseholdState } from "./src/household/mobileHouseholdState";
import {
  clearMobileSession,
  installMobileSession,
  forgetPendingJoin,
  joinHousehold,
  previewInvitation,
  type InvitationPreview,
  type PendingClaim,
  loadMobileSession,
  revokeAndClearMobileSession,
} from "./src/household/mobileSession";
import {
  activateMobileRequestIdentity,
  activeMobileRequestIdentity,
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
import { previewSavedRecipes } from "./src/screens/recipeSuggestions";
import { CookScreen, type CookRecipeDraft, type PreparedDishMealDraft } from "./src/screens/cookScreen";
import { KitchenScreen } from "./src/screens/kitchenScreen";
import { ProductDetailScreen } from "./src/screens/productDetailScreen";
import { SessionScreen } from "./src/screens/sessionScreen";
import { capturePackagePanel } from "./src/products/capturePackagePanel";
import { useProductWorkflow } from "./src/products/productWorkflow";
import {
  releaseRecoveryPhotoSource,
  retainRecoveryPhotoSource,
  retainedRecoveryPhotoSourceAvailable,
} from "./src/receipts/intake/recoveryMedia";
import { ReceiptIntakeScreen } from "./src/screens/receiptIntakeScreen";
import { recognizePrivateReceiptImage, recognizePrivateReceiptLabel } from "./modules/receipt-ocr";
import { ReceiptReviewScreen } from "./src/screens/receiptReviewScreen";
import { useReceiptReviewUiState } from "./src/receipts/review/receiptReviewUiState";
import {
  matchesAcceptedReceiptSource,
  normalizeReceiptImageSource,
  releaseNormalizedReceiptImageSource,
  releaseReceiptSource,
  retainReceiptSource,
  digestRetainedReceiptSource,
  retainedReceiptSourceAvailable,
} from "./src/receipts/intake/receiptSource";
import { StocktakeScreen } from "./src/screens/stocktakeScreen";
import { RestockScreen } from "./src/screens/restockScreen";
import { createShoppingActions } from "./src/shopping/shoppingActions";

type Screen = "kitchen" | "cook" | "intake" | "review" | "history" | "statistics" | "transfer" | "product" | "stocktake" | "restock";

const DUPLICATE_SHOPPING_ADD_ERROR = "This product is already on the Shopping list. Refresh Shopping to review it.";

function isDuplicateShoppingAddFailure(row: OutboxRow): boolean {
  if (row.kind !== "shopping_command" || row.state !== "failed" ||
    (row.last_error !== DUPLICATE_SHOPPING_ADD_ERROR && row.last_error !== `Error: ${DUPLICATE_SHOPPING_ADD_ERROR}`)) return false;
  try {
    return (JSON.parse(row.payload_json) as { action?: unknown }).action === "create";
  } catch {
    return false;
  }
}

function operationId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function mobileRecipeId(name: string): string {
  return `mobile:${name.trim().slice(0, 193)}`;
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
  const [invitation, setInvitation] = useState<InvitationPreview | PendingClaim | null>(null);
  const interruptedJoin = invitation !== null && "joining" in invitation;
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const [restoreFailed, setRestoreFailed] = useState(false);
  const restoring = requireAuthenticatedSessions && identity === undefined;
  useEffect(() => {
    if (!restoring) return;
    let active = true;
    void loadMobileSession(Platform.OS === "android" && process.env.EXPO_PUBLIC_GROCERIES_OFFLINE_SESSION === "1")
      .then((session) => {
        if (!active) return;
        if (!session) {
          setIdentity(null);
          return;
        }
        if ("joining" in session) {
          setInvitation(session);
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
        setRestoreFailed(true);
        setSessionError(sessionErrorMessage(reason));
        setIdentity(null);
      });
    return () => {
      active = false;
    };
  }, [restoring]);

  useEffect(() => () => clearMobileRequestIdentity(), []);

  async function cancelJoin() {
    if (sessionBusy || !invitation) return;
    setSessionBusy(true);
    try {
      const result = sessionError || interruptedJoin ? await forgetPendingJoin(invitation) : null;
      setInvitation(null);
      setSessionError(result === "unconfirmed"
        ? "This phone forgot the join request. The server may still have an active session. Ask the household operator to check access."
        : null);
    } catch (reason) {
      setSessionError(sessionErrorMessage(reason));
    } finally {
      setSessionBusy(false);
    }
  }

  async function connectSession(token: string): Promise<void> {
    if (sessionBusy || interruptedJoin) return;
    setSessionBusy(true);
    setSessionError(null);
    try {
      if (!invitation && token.trim().startsWith("invite_")) {
        setInvitation(await previewInvitation(token));
        return;
      }
      const session = invitation ? await joinHousehold(invitation) : await installMobileSession(token);
      setInvitation(null);
      setRestoreFailed(false);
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
      invitation={invitation && !interruptedJoin ? { householdName: invitation.householdName, memberName: invitation.memberName } : null}
      interruptedJoin={interruptedJoin}
      onRetrySaved={restoreFailed || interruptedJoin ? () => {
        setInvitation(null);
        setRestoreFailed(false);
        setSessionError(null);
        setIdentity(undefined);
      } : undefined}
      onCancel={() => void cancelJoin()}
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

const nativeReceiptSubmissionEnabled = Platform.OS === "android"
  && process.env.EXPO_PUBLIC_RECEIPT_OCR_SUBMISSION === "1";

function HouseholdApp(props: {
  identity: MobileRequestIdentity;
  onLoggedOut(reason: unknown | null): void;
}) {
  const access = mobileRequestAccess(props.identity);
  const [db, setDb] = useState<SQLite.SQLiteDatabase | null>(null);
  const [screen, setScreen] = useState<Screen>("kitchen");
  const [historyLotFocus, setHistoryLotFocus] = useState<{ lotId: string; displayName: string } | null>(null);
  const [lotMovementHistory, setLotMovementHistory] = useState<{
    lotId: string;
    movements: MovementItem[];
    nextBeforeMovementId?: string;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const lotMovementRequestId = useRef(0);
  const [priceHistoryPage, setPriceHistoryPage] = useState<{
    nextBeforePriceId: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ nextBeforePriceId: undefined, loading: false, error: null });
  const priceHistoryPageRequestId = useRef(0);
  const priceHistoryPageLoadingRef = useRef(false);
  const [purchaseHistoryPage, setPurchaseHistoryPage] = useState<{
    purchases: PurchaseItem[] | null;
    nextBeforePurchaseId: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ purchases: null, nextBeforePurchaseId: undefined, loading: false, error: null });
  const purchaseHistoryRequestId = useRef(0);
  const purchaseSnapshotGeneration = useRef(0);
  const purchaseHistoryLoadingRef = useRef(false);
  const receiptState = useMobileReceiptState();
  const householdState = useMobileHouseholdState();
  const [olderMovementHistory, setOlderMovementHistory] = useState<{
    movements: MovementItem[];
    nextBeforeMovementId?: string | null;
    loading: boolean;
    error: string | null;
  }>({ movements: [], loading: false, error: null });
  const olderMovementRequestId = useRef(0);
  const olderMovementLoadingRef = useRef(false);
  const movementSnapshotSignature = JSON.stringify(householdState.movements);
  useEffect(() => {
    olderMovementRequestId.current += 1;
    olderMovementLoadingRef.current = false;
    setOlderMovementHistory({ movements: [], loading: false, error: null });
  }, [movementSnapshotSignature]);
  const [minimumStockRules, setMinimumStockRules] = useState<MinimumStockRule[]>([]);
  const [shoppingIntents, setShoppingIntents] = useState<ShoppingIntent[]>([]);
  const [historyLinkedMovementIds, setHistoryLinkedMovementIds] = useState<string[] | null>(null);
  const [historyLinksError, setHistoryLinksError] = useState<string | null>(null);
  const historyLinksRequestId = useRef(0);
  const [recurringShoppingSuggestions, setRecurringShoppingSuggestions] = useState<RecurringShoppingSuggestion[]>([]);
  const [stocktakeInput, setStocktakeInput] = useState("");
  const [stocktakePhotoAnalysis, setStocktakePhotoAnalysis] = useState<{
    sessionId: string;
    analysis: StocktakePhotoAnalysis;
  } | null>(null);
  const [recipes, setRecipes] = useState<RecipeSummary[]>([]);
  const [cookFocus, setCookFocus] = useState<{ lotId?: string; productId?: string }>({});
  const [pantryPending, setPantryPending] = useState(false);
  const [checkingRecipes, setCheckingRecipes] = useState(false);
  const suggestionRun = useRef(0);
  useEffect(() => {
    if (screen === "cook") return () => { suggestionRun.current += 1; };
  }, [screen]);
  const [recipeSuggestions, setRecipeSuggestions] = useState<RecipePreview[]>([]);
  const [preparedDishes, setPreparedDishes] = useState<PreparedDishSummary[]>([]);
  const [completedDishesNextCursor, setCompletedDishesNextCursor] = useState<string | null>(null);
  const [completedDishesPageLoading, setCompletedDishesPageLoading] = useState(false);
  const [completedDishesPageError, setCompletedDishesPageError] = useState<string | null>(null);
  const [completedDishesSearch, setCompletedDishesSearch] = useState("");
  const completedDishesSearchRef = useRef("");
  const completedDishesPageRequestId = useRef(0);
  const completedDishesPageLoadingRef = useRef(false);
  const [preparedDishHistory, setPreparedDishHistory] = useState<{
    preparationId: string;
    detail: PreparedDishDetail | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const preparedDishHistoryRequestId = useRef(0);
  const [preparationRecoveryNeeded, setPreparationRecoveryNeeded] = useState(false);
  const preparationAppliedRef = useRef<string | null>(null);
  const preparationReadGeneration = useRef(0);
  const cookScreenLoadId = useRef(0);
  const [householdMembers, setHouseholdMembers] = useState<HouseholdMember[]>([]);
  const [householdStatistics, setHouseholdStatistics] = useState<HouseholdStatistics | null>(null);
  const [householdStatisticsLoading, setHouseholdStatisticsLoading] = useState(false);
  const [householdStatisticsError, setHouseholdStatisticsError] = useState<string | null>(null);
  const [recipePreview, setRecipePreview] = useState<RecipePreview | null>(null);
  const [recipeDefinition, setRecipeDefinition] = useState<RecipeDefinition | null>(null);
  const [nestedRecipeDefinitions, setNestedRecipeDefinitions] = useState<RecipeDefinition[]>([]);
  const [shoppingRecoveryNeeded, setShoppingRecoveryNeeded] = useState(false);
  const [duplicateShoppingAdd, setDuplicateShoppingAdd] = useState<OutboxRow | null>(null);
  const [shoppingReady, setShoppingReady] = useState(false);
  const shoppingAppliedRef = useRef<string | null>(null);
  const shoppingGeneration = useRef(0);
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
    nextOperationId: operationId,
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
    submit: submitShoppingCommand,
    checkRecovery: checkShoppingRecovery,
    refreshHouseholdSnapshot: async () => {
      if (!household) throw new Error("Kitchen data is still loading.");
      await household.refreshRemote();
    },
    setMessage: actionFeedback.setMessage,
  });
  function importShoppingBarcode(
    barcode: string,
    addToShopping?: { quantity?: { value: number; unit: Unit }; note?: string },
  ): void {
    void actionFeedback.runBusy(async () => {
      if (!household) throw new Error("Kitchen data is still loading.");
      let result: Awaited<ReturnType<typeof importOpenFoodFactsProduct>>;
      try {
        result = await importOpenFoodFactsProduct(barcode);
      } catch (reason) {
        if (reason instanceof ApiRequestError && reason.status === 502) {
          throw new Error("Open Food Facts lookup is unavailable. Try again.");
        }
        if (reason instanceof ApiRequestTimeoutError || reason instanceof TypeError) {
          throw new Error("Barcode lookup could not connect. Check your connection and retry.");
        }
        throw reason;
      }
      if (!result.product) {
        actionFeedback.setMessage(`No exact Open Food Facts product found for ${barcode}.`);
        return;
      }
      await household.refreshRemote();
      if (!addToShopping) {
        actionFeedback.setMessage(`Found ${result.product.displayName}. Tap Add to place it on your shopping list.`);
        return;
      }
      if (shoppingIntents.some((intent) => intent.productId === result.product?.id)) {
        actionFeedback.setMessage(`${result.product.displayName} is already on your shopping list.`);
        return;
      }
      await shoppingActions.submitAdd(result.product.id, addToShopping.quantity, addToShopping.note);
    });
  }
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
      setPurchases: (purchases) => {
        ++purchaseHistoryRequestId.current;
        ++purchaseSnapshotGeneration.current;
        purchaseHistoryLoadingRef.current = false;
        householdState.setPurchases(purchases);
        setPurchaseHistoryPage({ purchases: null, nextBeforePurchaseId: undefined, loading: false, error: null });
        if (screenRef.current === "history") loadInitialPurchaseHistory();
      },
      setPrices: (prices) => {
        ++priceHistoryPageRequestId.current;
        priceHistoryPageLoadingRef.current = false;
        householdState.setPrices(prices);
        setPriceHistoryPage({ nextBeforePriceId: undefined, loading: false, error: null });
        if (screenRef.current === "history") loadInitialPriceHistory();
      },
      setProducts: householdState.setProducts,
      setMatchingMetrics: householdState.setMatchingMetrics,
      reconcileShopping: (state, id) => {
        shoppingAppliedRef.current = id;
        shoppingGeneration.current += 1;
        setMinimumStockRules(state.rules);
        setShoppingIntents(state.intents);
        setRecurringShoppingSuggestions(state.recurringSuggestions);
        setShoppingReady(true);
        setShoppingRecoveryNeeded(false);
        setDuplicateShoppingAdd(null);
      },
      reconcilePreparedDishes: (dishes, id) => {
        preparationAppliedRef.current = id;
        preparationReadGeneration.current += 1;
        completedDishesPageRequestId.current += 1;
        completedDishesPageLoadingRef.current = false;
        setCompletedDishesNextCursor(null);
        setCompletedDishesPageLoading(false);
        setCompletedDishesPageError(null);
        if (screenRef.current === "cook") {
          setPreparedDishes(dishes.filter((dish) => dish.active));
          searchCompletedDishes(completedDishesSearchRef.current);
        } else {
          setPreparedDishes(dishes);
        }
        setRecipePreview(null);
        setRecipeSuggestions([]);
        setCheckingRecipes(false);
        setPreparationRecoveryNeeded(false);
      },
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
    setCachedReview: receiptState.setCachedReview,
    isCachedReview: receiptState.isCachedReview,
    updateActiveDraft: receiptState.updateActiveDraft,
    updateRecoveryPhotos: receiptState.updateRecoveryPhotos,
    setRecoveryUpload: receiptState.setRecoveryUpload,
    setProductDetail,
    setMatchingLineId: receiptReviewUiState.setMatchingLineId,
    setProductSearch: receiptReviewUiState.setProductSearch,
    setPantry: householdState.setPantry,
    setMessage: actionFeedback.setMessage,
    setScreen: (next) => setScreen(next),
    receiptSourceAvailable: retainedReceiptSourceAvailable,
    matchesAcceptedReceiptSource,
    normalizeReceiptImage: normalizeReceiptImageSource,
    releaseNormalizedReceiptImage: releaseNormalizedReceiptImageSource,
    retainReceiptSource,
    releaseReceiptSource,
    retainRecoveryPhotoSource,
    releaseRecoveryPhotoSource,
    recognizeReceiptImage: nativeReceiptSubmissionEnabled ? recognizePrivateReceiptImage : undefined,
    digestReceiptSource: digestRetainedReceiptSource,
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
    chooseImage: () => ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsMultipleSelection: true,
      quality: 1,
    }),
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

  function addActiveStocktakeFoundItem(item: Omit<AddStocktakeFoundItemRequest, "clientItemId"> & { clientItemId: string }): Promise<boolean> {
    const stocktake = householdState.stocktake;
    if (!stocktake) return Promise.resolve(false);
    return actionFeedback.runBusy(async () => {
      const updated = await addStocktakeFoundItem(stocktake.id, item);
      householdState.setStocktake(updated);
      actionFeedback.setMessage(`${item.displayName} added to the stocktake review. Pantry changes when you apply the stocktake.`);
    });
  }

  function removeActiveStocktakeFoundItem(clientItemId: string): Promise<boolean> {
    const stocktake = householdState.stocktake;
    if (!stocktake) return Promise.resolve(false);
    return actionFeedback.runBusy(async () => {
      const updated = await removeStocktakeFoundItem(stocktake.id, clientItemId);
      householdState.setStocktake(updated);
      actionFeedback.setMessage("Found item removed from stocktake review. Pantry is unchanged.");
    });
  }

  function updateActiveStocktakeFoundItem(
    clientItemId: string,
    request: { expectedCountedQuantity: number; countedQuantity: number },
  ): Promise<boolean> {
    const stocktake = householdState.stocktake;
    if (!stocktake) return Promise.resolve(false);
    return actionFeedback.runBusy(async () => {
      const updated = await updateStocktakeFoundItem(stocktake.id, clientItemId, request);
      householdState.setStocktake(updated);
      actionFeedback.setMessage("Reviewed quantity updated. Pantry changes when you apply the stocktake.");
    });
  }

  function renameActiveStocktakeFoundItem(
    clientItemId: string,
    request: { expectedDisplayName: string; displayName: string },
  ): Promise<boolean> {
    const stocktake = householdState.stocktake;
    if (!stocktake) return Promise.resolve(false);
    return actionFeedback.runBusy(async () => {
      const updated = await renameStocktakeFoundItem(stocktake.id, clientItemId, request);
      householdState.setStocktake(updated);
      actionFeedback.setMessage("Reviewed product name updated. Pantry changes when you apply the stocktake.");
    });
  }

  function relocateActiveStocktakeFoundItem(
    clientItemId: string,
    request: { expectedLocation: string | null; location: string | null },
  ): Promise<boolean> {
    const stocktake = householdState.stocktake;
    if (!stocktake) return Promise.resolve(false);
    return actionFeedback.runBusy(async () => {
      const updated = await relocateStocktakeFoundItem(stocktake.id, clientItemId, request);
      householdState.setStocktake(updated);
      actionFeedback.setMessage("Reviewed storage location updated. Pantry changes when you apply the stocktake.");
    });
  }

  function linkActiveStocktakeFoundItem(
    clientItemId: string,
    request: { expectedProductId: string | null; productId: string | null },
  ): Promise<boolean> {
    const stocktake = householdState.stocktake;
    if (!stocktake) return Promise.resolve(false);
    return actionFeedback.runBusy(async () => {
      const updated = await linkStocktakeFoundItem(stocktake.id, clientItemId, request);
      householdState.setStocktake(updated);
      actionFeedback.setMessage("Reviewed product identity updated. Pantry changes when you apply the stocktake.");
    });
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

  function startSuggestions(list: RecipeSummary[], known?: RecipePreview) {
    const run = ++suggestionRun.current;
    const generation = preparationReadGeneration.current;
    const current = () => run === suggestionRun.current && generation === preparationReadGeneration.current;
    const reusable = known && list.some(item => item.id === known.recipe.id
      && item.version === known.recipe.version && item.servings === known.servings);
    const remaining = reusable ? list.filter(item => item.id !== known.recipe.id) : list;
    setRecipeSuggestions(reusable ? [known] : []);
    setCheckingRecipes(remaining.length > 0);
    void previewSavedRecipes(remaining, current, ready => {
      setRecipeSuggestions(previous => [...previous, ...ready]);
    }).then(() => {
      if (current()) setCheckingRecipes(false);
    });
  }

  function openCookScreen(focus: typeof cookFocus = {}): void {
    setCookFocus(focus);
    completedDishesSearchRef.current = "";
    setCompletedDishesSearch("");
    loadCookScreen(false);
  }

  function refreshCookScreen(overrides?: RecipeBatchIngredientOverride[]): void {
    loadCookScreen(true, overrides);
  }

  function loadCookScreen(preserveRecipeDraft: boolean, overrides?: RecipeBatchIngredientOverride[]): void {
    const loadId = ++cookScreenLoadId.current;
    suggestionRun.current += 1;
    setCheckingRecipes(true);
    preparedDishHistoryRequestId.current += 1;
    const completedRequestId = ++completedDishesPageRequestId.current;
    const completedSearch = completedDishesSearchRef.current;
    completedDishesPageLoadingRef.current = false;
    setCompletedDishesNextCursor(null);
    setCompletedDishesPageLoading(false);
    setCompletedDishesPageError(null);
    setPreparedDishHistory(null);
    preparationReadGeneration.current += 1;
    setScreen("cook");
    if (!preserveRecipeDraft) {
      setRecipePreview(null);
      setRecipeSuggestions([]);
      setRecipes([]);
    }
    setPreparedDishes([]);
    void actionFeedback.runBusy(async () => {
      if (!db) throw new Error("Kitchen data is still loading.");
      while (loadId === cookScreenLoadId.current) {
        const generation = preparationReadGeneration.current;
        const queued = await unresolvedOutbox(db, access);
        if (loadId !== cookScreenLoadId.current) return;
        if (generation !== preparationReadGeneration.current) continue;
        const needsRecovery = queued.some((row) => row.kind === "preparation_command");
        setPantryPending(queued.some(row => ["consume", "discard", "correction", "relocate_lot", "undo_movement",
          "open_lot", "printed_expiry", "printed_label", "freshness_assessment", "stocktake_apply", "confirm_purchase", "preparation_command"].includes(row.kind)));
        setPreparationRecoveryNeeded(needsRecovery);
        await checkShoppingRecovery();
        if (loadId !== cookScreenLoadId.current) return;
        if (generation !== preparationReadGeneration.current) continue;
        if (needsRecovery) return;
        if (preserveRecipeDraft) {
          await household?.refreshRemote();
          if (loadId !== cookScreenLoadId.current) return;
          if (generation !== preparationReadGeneration.current) continue;
        }
        const [nextRecipes, nextActiveDishes, nextHouseholdMembers, completedPageResult] = await Promise.all([
          fetchRecipes(),
          fetchPreparedDishes("active"),
          fetchHouseholdMembers(),
          (completedSearch
            ? fetchCompletedPreparedDishPage(5, undefined, completedSearch)
            : fetchCompletedPreparedDishPage(5)).then(
            (page) => ({ page, error: null as string | null }),
            (error: unknown) => ({
              page: { preparations: [] as PreparedDishSummary[], nextCursor: null },
              error: error instanceof Error ? error.message : "Could not load completed dishes.",
            }),
          ),
        ]);
        if (loadId !== cookScreenLoadId.current) return;
        if (generation !== preparationReadGeneration.current) continue;
        setRecipes(nextRecipes);
        setPreparedDishes((current) => [...nextActiveDishes, ...(
          completedRequestId === completedDishesPageRequestId.current
            ? completedPageResult.page.preparations
            : current.filter((dish) => !dish.active)
        )]);
        if (completedRequestId === completedDishesPageRequestId.current) {
          setCompletedDishesNextCursor(completedPageResult.page.nextCursor);
          setCompletedDishesPageError(completedPageResult.error);
        }
        setHouseholdMembers(nextHouseholdMembers);
        const selected = preserveRecipeDraft && recipePreview && nextRecipes.some(item =>
          item.id === recipePreview.recipe.id && item.version === recipePreview.recipe.version) ? recipePreview : null;
        const custom = selected && (overrides?.length || nextRecipes.some(item =>
          item.id === selected.recipe.id && item.servings !== selected.servings));
        // A selected batch must be rechecked before it can be used. Other recipes
        // can finish in the background without holding the entire screen busy.
        startSuggestions(selected && !custom ? nextRecipes.filter(item => item.id !== selected.recipe.id) : nextRecipes);
        if (selected) {
          const batch = await previewRecipeVersion(selected.recipe.id, selected.recipe.version,
            selected.servings, overrides).catch(() => null);
          if (loadId !== cookScreenLoadId.current || generation !== preparationReadGeneration.current) return;
          if (!batch) actionFeedback.setMessage("Could not refresh this batch. Review the recipe again.");
          if (batch && !custom) setRecipeSuggestions(previous => [...previous, batch]);
          setRecipePreview(batch);
        } else {
          setRecipePreview(null);
        }
        return;
      }
    }).then(loaded => {
      if (!loaded && loadId === cookScreenLoadId.current) {
        setCheckingRecipes(false);
        setRecipeSuggestions([]);
        setRecipePreview(null);
      }
    });
  }

  function loadOlderHouseholdMovements(): void {
    if (olderMovementLoadingRef.current || olderMovementHistory.nextBeforeMovementId === null ||
        householdState.movements.length < 100) return;
    const before = olderMovementHistory.nextBeforeMovementId
      ?? householdState.movements[householdState.movements.length - 1]?.id;
    if (!before) return;
    const requestId = ++olderMovementRequestId.current;
    olderMovementLoadingRef.current = true;
    setOlderMovementHistory((current) => ({ ...current, loading: true, error: null }));
    void fetchOlderMovements(before).then(
      (page) => {
        if (requestId !== olderMovementRequestId.current) return;
        setOlderMovementHistory((current) => {
          const knownIds = new Set([...householdState.movements, ...current.movements].map((movement) => movement.id));
          return {
            ...current,
            movements: [...current.movements, ...page.movements.filter((movement) => !knownIds.has(movement.id))],
            nextBeforeMovementId: page.nextBeforeMovementId ?? null,
          };
        });
      },
      (error: unknown) => {
        if (requestId !== olderMovementRequestId.current) return;
        setOlderMovementHistory((current) => ({
          ...current,
          error: error instanceof Error ? error.message : "Could not fetch movement history.",
        }));
      },
    ).finally(() => {
      if (requestId !== olderMovementRequestId.current) return;
      olderMovementLoadingRef.current = false;
      setOlderMovementHistory((current) => ({ ...current, loading: false }));
    });
  }

  function searchCompletedDishes(query: string): void {
    const search = query.trim();
    if (search.length > 100) return;
    completedDishesSearchRef.current = search;
    setCompletedDishesSearch(search);
    const requestId = ++completedDishesPageRequestId.current;
    const loadId = cookScreenLoadId.current;
    const generation = preparationReadGeneration.current;
    completedDishesPageLoadingRef.current = true;
    setCompletedDishesPageLoading(true);
    setCompletedDishesPageError(null);
    setCompletedDishesNextCursor(null);
    setPreparedDishes((current) => current.filter((dish) => dish.active));
    preparedDishHistoryRequestId.current += 1;
    setPreparedDishHistory(null);
    void (search
      ? fetchCompletedPreparedDishPage(5, undefined, search)
      : fetchCompletedPreparedDishPage(5)).then(
      (page) => {
        if (requestId !== completedDishesPageRequestId.current || loadId !== cookScreenLoadId.current ||
            generation !== preparationReadGeneration.current || screenRef.current !== "cook") return;
        setPreparedDishes((current) => [...current.filter((dish) => dish.active), ...page.preparations]);
        setCompletedDishesNextCursor(page.nextCursor);
      },
      (error: unknown) => {
        if (requestId !== completedDishesPageRequestId.current || loadId !== cookScreenLoadId.current ||
            generation !== preparationReadGeneration.current || screenRef.current !== "cook") return;
        setCompletedDishesPageError(error instanceof Error ? error.message : "Could not search completed dishes.");
      },
    ).finally(() => {
      if (requestId !== completedDishesPageRequestId.current) return;
      completedDishesPageLoadingRef.current = false;
      setCompletedDishesPageLoading(false);
    });
  }

  function loadMoreCompletedDishes(): Promise<boolean> {
    if (completedDishesPageLoadingRef.current ||
        (!completedDishesNextCursor && !completedDishesPageError)) return Promise.resolve(false);
    const requestId = ++completedDishesPageRequestId.current;
    const loadId = cookScreenLoadId.current;
    const generation = preparationReadGeneration.current;
    completedDishesPageLoadingRef.current = true;
    setCompletedDishesPageLoading(true);
    setCompletedDishesPageError(null);
    return (completedDishesSearchRef.current
      ? fetchCompletedPreparedDishPage(5, completedDishesNextCursor ?? undefined, completedDishesSearchRef.current)
      : fetchCompletedPreparedDishPage(5, completedDishesNextCursor ?? undefined)).then(
      (page) => {
        if (requestId !== completedDishesPageRequestId.current || loadId !== cookScreenLoadId.current ||
            generation !== preparationReadGeneration.current || screenRef.current !== "cook") return false;
        setPreparedDishes((current) => {
          const existingIds = new Set(current.map((dish) => dish.preparationId));
          return [...current, ...page.preparations.filter((dish) => !existingIds.has(dish.preparationId))];
        });
        setCompletedDishesNextCursor(page.nextCursor);
        return true;
      },
      (error: unknown) => {
        if (requestId !== completedDishesPageRequestId.current || loadId !== cookScreenLoadId.current ||
            generation !== preparationReadGeneration.current || screenRef.current !== "cook") return false;
        setCompletedDishesPageError(error instanceof Error ? error.message : "Could not load completed dishes.");
        return false;
      },
    ).finally(() => {
      if (requestId !== completedDishesPageRequestId.current) return;
      completedDishesPageLoadingRef.current = false;
      setCompletedDishesPageLoading(false);
    });
  }

  async function loadHistoryReplacementLinks(): Promise<void> {
    const requestId = ++historyLinksRequestId.current;
    setHistoryLinkedMovementIds(null);
    setHistoryLinksError(null);
    try {
      const intents = await fetchShoppingIntents(true);
      if (requestId !== historyLinksRequestId.current || screenRef.current !== "history") return;
      setHistoryLinkedMovementIds(intents.flatMap((intent) => intent.sourceMovementId ? [intent.sourceMovementId] : []));
    } catch {
      if (requestId !== historyLinksRequestId.current || screenRef.current !== "history") return;
      setHistoryLinksError("Existing replacement requests could not be checked. Retry before adding replacements.");
    }
  }

  function loadLotMovementPage(lotId: string, beforeMovementId?: string): void {
    const requestId = ++lotMovementRequestId.current;
    setLotMovementHistory((previous) => ({
      lotId,
      movements: beforeMovementId && previous?.lotId === lotId ? previous.movements : [],
      nextBeforeMovementId: beforeMovementId,
      loading: true,
      error: null,
    }));
    void fetchLotMovements(lotId, beforeMovementId).then((page) => {
      if (requestId !== lotMovementRequestId.current) return;
      setLotMovementHistory((previous) => {
        if (previous?.lotId !== lotId) return previous;
        const existing = beforeMovementId ? previous.movements : [];
        const seen = new Set(existing.map((movement) => movement.id));
        return {
          lotId,
          movements: [...existing, ...page.movements.filter((movement) => !seen.has(movement.id))],
          nextBeforeMovementId: page.nextBeforeMovementId,
          loading: false,
          error: null,
        };
      });
    }).catch((error: unknown) => {
      if (requestId !== lotMovementRequestId.current) return;
      setLotMovementHistory((previous) => previous?.lotId === lotId
        ? { ...previous, loading: false, error: error instanceof Error ? error.message : String(error) }
        : previous);
    });
  }

  function openHistoryScreen(lot?: PantryItem): void {
    ++purchaseHistoryRequestId.current;
    purchaseHistoryLoadingRef.current = false;
    setPurchaseHistoryPage({ purchases: null, nextBeforePurchaseId: undefined, loading: false, error: null });
    ++priceHistoryPageRequestId.current;
    priceHistoryPageLoadingRef.current = false;
    setPriceHistoryPage({ nextBeforePriceId: undefined, loading: false, error: null });
    ++lotMovementRequestId.current;
    setHistoryLotFocus(lot ? { lotId: lot.lotId, displayName: lot.displayName } : null);
    if (lot) loadLotMovementPage(lot.lotId);
    else setLotMovementHistory(null);
    setScreen("history");
    screenRef.current = "history";
    loadInitialPurchaseHistory();
    loadInitialPriceHistory();
    void loadHistoryReplacementLinks();
  }

  function loadInitialPurchaseHistory(): void {
    const requestId = ++purchaseHistoryRequestId.current;
    purchaseHistoryLoadingRef.current = true;
    setPurchaseHistoryPage({ purchases: null, nextBeforePurchaseId: undefined, loading: true, error: null });
    void fetchPurchaseHistoryPage().then((page) => {
      if (requestId !== purchaseHistoryRequestId.current || screenRef.current !== "history") return;
      setPurchaseHistoryPage({
        purchases: page.purchases,
        nextBeforePurchaseId: page.nextBeforePurchaseId ?? null,
        loading: false,
        error: null,
      });
    }).catch((error: unknown) => {
      if (requestId !== purchaseHistoryRequestId.current || screenRef.current !== "history") return;
      setPurchaseHistoryPage({
        purchases: null, nextBeforePurchaseId: undefined, loading: false,
        error: error instanceof Error ? error.message : "Unable to refresh purchase history.",
      });
    }).finally(() => {
      if (requestId === purchaseHistoryRequestId.current) purchaseHistoryLoadingRef.current = false;
    });
  }

  function loadOlderPurchaseHistory(): void {
    if (purchaseHistoryLoadingRef.current) return;
    const before = purchaseHistoryPage.nextBeforePurchaseId;
    if (!before) return;
    const requestId = ++purchaseHistoryRequestId.current;
    purchaseHistoryLoadingRef.current = true;
    setPurchaseHistoryPage((current) => ({ ...current, loading: true, error: null }));
    void fetchPurchaseHistoryPage(before).then((page) => {
      if (requestId !== purchaseHistoryRequestId.current || screenRef.current !== "history") return;
      setPurchaseHistoryPage((current) => {
        if (!current.purchases?.some((purchase) => purchase.id === before)) return current;
        const seen = new Set(current.purchases.map((purchase) => purchase.id));
        return {
          purchases: [...current.purchases, ...page.purchases.filter((purchase) => {
            if (seen.has(purchase.id)) return false;
            seen.add(purchase.id);
            return true;
          })],
          nextBeforePurchaseId: page.nextBeforePurchaseId ?? null,
          loading: false,
          error: null,
        };
      });
    }).catch((error: unknown) => {
      if (requestId !== purchaseHistoryRequestId.current || screenRef.current !== "history") return;
      setPurchaseHistoryPage((current) => ({
        ...current, loading: false,
        error: error instanceof Error ? error.message : "Unable to read older purchases.",
      }));
    }).finally(() => {
      if (requestId === purchaseHistoryRequestId.current) purchaseHistoryLoadingRef.current = false;
    });
  }

  function loadInitialPriceHistory(): void {
    const requestId = ++priceHistoryPageRequestId.current;
    priceHistoryPageLoadingRef.current = true;
    setPriceHistoryPage({ nextBeforePriceId: undefined, loading: true, error: null });
    void fetchPriceHistoryPage().then((page) => {
      if (requestId !== priceHistoryPageRequestId.current || screenRef.current !== "history") return;
      householdState.setPrices(page.prices);
      setPriceHistoryPage({ nextBeforePriceId: page.nextBeforePriceId ?? null, loading: false, error: null });
    }).catch((error: unknown) => {
      if (requestId !== priceHistoryPageRequestId.current || screenRef.current !== "history") return;
      setPriceHistoryPage({
        nextBeforePriceId: undefined, loading: false,
        error: error instanceof Error ? error.message : "Unable to refresh paid prices.",
      });
    }).finally(() => {
      if (requestId === priceHistoryPageRequestId.current) priceHistoryPageLoadingRef.current = false;
    });
  }

  function loadOlderPriceHistory(): void {
    if (priceHistoryPageLoadingRef.current) return;
    const before = priceHistoryPage.nextBeforePriceId;
    if (!before) return;
    const requestId = ++priceHistoryPageRequestId.current;
    priceHistoryPageLoadingRef.current = true;
    setPriceHistoryPage((current) => ({ ...current, loading: true, error: null }));
    void fetchOlderPrices(before).then((page) => {
      if (requestId !== priceHistoryPageRequestId.current || screenRef.current !== "history") return;
      householdState.setPrices((current) => {
        if (!current.some((item) => item.id === before)) return current;
        const seen = new Set(current.map((item) => item.id));
        const newPrices = page.prices.filter((item) => {
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        });
        return [...current, ...newPrices];
      });
      setPriceHistoryPage({ nextBeforePriceId: page.nextBeforePriceId ?? null, loading: false, error: null });
    }).catch((error: unknown) => {
      if (requestId !== priceHistoryPageRequestId.current || screenRef.current !== "history") return;
      setPriceHistoryPage((current) => ({
        ...current, loading: false,
        error: error instanceof Error ? error.message : "Unable to read older paid prices.",
      }));
    }).finally(() => {
      if (requestId === priceHistoryPageRequestId.current) priceHistoryPageLoadingRef.current = false;
    });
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
      const previousAttempt = await readHouseholdTransferExportAttempt(db, access);
      const pendingOperations = previousAttempt ? [] : await snapshotHouseholdTransferPendingOutbox(db, access);
      const result = await exportHouseholdTransferArchive(props.identity, pendingOperations, {
        previousAttempt,
        onAttemptChange: (attempt) => saveHouseholdTransferExportAttempt(db, access, attempt),
      });
      if (!result || sessionTransitioningRef.current || activeMobileRequestIdentity() !== props.identity) return;
      actionFeedback.setMessage(`Saved ${result.fileName} · ${result.sizeBytes} bytes.\nSHA-256 ${result.sha256}`);
    });
  }

  function importHouseholdArchive(): void {
    void actionFeedback.runBusy(async () => {
      if (!db) throw new Error("Local database is still starting");
      const result = await importHouseholdTransferArchive(
        props.identity,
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
      if (!result || sessionTransitioningRef.current || activeMobileRequestIdentity() !== props.identity) return;
      const warning = result.legacyStocktakeEvidenceMissing
        ? " This older backup omits reviewed finds and photo groupings. Recheck the stocktake before applying it."
        : "";
      const success = `Imported ${result.insertedRecords} new records · ${result.existingRecords} already present.${warning}`;
      if (!household) {
        actionFeedback.setMessage(success);
        return;
      }
      try {
        await household.refreshLocal();
        if (sessionTransitioningRef.current || activeMobileRequestIdentity() !== props.identity) return;
        await household.refreshRemote();
        actionFeedback.setMessage(success);
      } catch {
        actionFeedback.setMessage(`${success} Use Sync household to refresh this device.`);
      }
    });
  }

  function previewSavedRecipe(recipe: RecipeSummary, overrides?: RecipeBatchIngredientOverride[]): void {
    void actionFeedback.runBusy(async () => {
      const generation = preparationReadGeneration.current;
      const result = await Promise.all([
        fetchRecipeVersionGraph(recipe.id, recipe.version),
        overrides
          ? previewRecipeVersion(recipe.id, recipe.version, recipe.servings, overrides)
          : previewRecipeVersion(recipe.id, recipe.version, recipe.servings),
      ]).catch((error: unknown) => {
        if (generation !== preparationReadGeneration.current) return null;
        setRecipePreview(null);
        if (!overrides) setRecipeSuggestions(current => current.filter(item => item.recipe.id !== recipe.id));
        actionFeedback.reportError(error);
        return null;
      });
      if (!result || generation !== preparationReadGeneration.current) return;
      const [definitions, preview] = result;
      setRecipeDefinition(definitions[0] ?? null);
      setNestedRecipeDefinitions(definitions.slice(1));
      setRecipePreview(preview);
      if (!overrides) {
        setRecipeSuggestions(current => [...current.filter(item => item.recipe.id !== preview.recipe.id), preview]);
      }
    });
  }

  function savePantryRecipe(draft: CookRecipeDraft): Promise<boolean> {
    return actionFeedback.runBusy(async () => {
      const generation = preparationReadGeneration.current;
      const recipeId = draft.editing?.id ?? draft.creatingId ?? mobileRecipeId(draft.name);
      let currentVersion = draft.creatingId ? 0 : (recipes.find((recipe) => recipe.id === recipeId)?.version ?? 0);
      if (draft.editing) {
        const latest = (await fetchRecipes()).find((recipe) => recipe.id === recipeId);
        if (!latest || latest.version !== draft.editing.version) {
          throw new Error("This recipe has a newer version. Refresh Cook before editing again.");
        }
        currentVersion = draft.editing.version;
      }
      const usedIngredientIds = new Set(draft.ingredients.flatMap((ingredient) => ingredient.id ? [ingredient.id] : []));
      function uniqueId(base: string, used: Set<string>): string {
        let candidate = base;
        let suffix = 2;
        while (used.has(candidate)) candidate = `${base}-${suffix++}`;
        used.add(candidate);
        return candidate;
      }
      const recipe: RecipeDefinition = {
        id: recipeId,
        version: currentVersion + 1,
        name: draft.name,
        servings: draft.servings,
        ingredients: draft.ingredients.map((ingredient, index) => {
          if (ingredient.kind === "recipe") return {
            id: ingredient.id ?? uniqueId(`ingredient-${index + 1}`, usedIngredientIds),
            kind: "recipe" as const,
            recipeId: ingredient.recipeId,
            recipeVersion: ingredient.recipeVersion,
            servings: ingredient.servings,
          };
          const usedSubstitutionIds = new Set(ingredient.substitutions?.flatMap((item) => item.id ? [item.id] : []) ?? []);
          return {
            id: ingredient.id ?? uniqueId(`ingredient-${index + 1}`, usedIngredientIds),
            kind: "product" as const,
            productId: ingredient.productId,
            quantity: { value: ingredient.quantity, unit: ingredient.unit },
            ...(ingredient.substitutions?.length
              ? {
                  substitutions: ingredient.substitutions.map((substitution, substitutionIndex) => ({
                    id: substitution.id ?? uniqueId(
                      `substitution-${index + 1}-${substitutionIndex + 1}`,
                      usedSubstitutionIds,
                    ),
                    productId: substitution.productId,
                    quantity: { value: substitution.quantity, unit: substitution.unit },
                    status: substitution.status ?? "estimated" as const,
                    provenance: substitution.provenance ?? { kind: "recipe_author" },
                  })),
                }
              : {}),
          };
        }),
      };
      const saved = await saveRecipeVersion(recipe);
      const [nextRecipes, definitions, preview] = await Promise.all([
        fetchRecipes(),
        saved.recipe.ingredients.some((ingredient) => ingredient.kind === "recipe")
          ? fetchRecipeVersionGraph(saved.recipe.id, saved.recipe.version)
          : Promise.resolve([saved.recipe]),
        previewRecipeVersion(saved.recipe.id, saved.recipe.version, saved.recipe.servings),
      ]);
      if (generation !== preparationReadGeneration.current) {
        actionFeedback.setMessage(`Saved ${saved.recipe.name}. Reopen Cook to refresh recipes.`);
        return;
      }
      setRecipes(nextRecipes);
      setRecipeDefinition(definitions[0] ?? saved.recipe);
      setNestedRecipeDefinitions(definitions.slice(1));
      setRecipePreview(preview);
      startSuggestions(nextRecipes, preview);
      actionFeedback.setMessage(`Saved ${saved.recipe.name}.`);
    });
  }

  async function submitPreparationCommand(command: PreparationCommand): Promise<boolean> {
    if (!db || !household) throw new Error("Kitchen data is still loading.");
    preparedDishHistoryRequestId.current += 1;
    completedDishesPageRequestId.current += 1;
    completedDishesPageLoadingRef.current = false;
    setCompletedDishesNextCursor(null);
    setCompletedDishesPageLoading(false);
    setCompletedDishesPageError(null);
    setPreparedDishHistory(null);
    const { operationId: id, eventAt } = command.request;
    await enqueueOperation(db, access, { operationId: id, kind: "preparation_command", payload: command, eventAt });
    preparationReadGeneration.current += 1;
    setPreparationRecoveryNeeded(true);
    await household.refreshLocal();
    const dispatched = await household.replayThroughOperation(id);
    await household.refreshLocal();
    if (!dispatched) {
      const remaining = await outboxOperation(db, access, id);
      if (!remaining) {
        // A foreground replay can clear the row before this targeted replay starts.
        setPreparationRecoveryNeeded(false);
        if (preparationAppliedRef.current === id) return true;
        setRecipePreview(null);
        setRecipeSuggestions([]);
        setPreparedDishes([]);
        actionFeedback.setMessage("Queued change is no longer present. Reopen Cook to check current server state.");
        return false;
      }
      actionFeedback.setMessage(remaining?.state === "failed"
        ? "Cooking or prepared-dish change needs review. Open queued changes in Kitchen."
        : "Cooking or prepared-dish change is queued. Open Kitchen to retry or check its status.");
      return false;
    }
    if (dispatched.kind !== "preparation_command") throw new Error("Unexpected preparation replay result");
    setPreparationRecoveryNeeded(false);
    return true;
  }

  function viewPreparedDishHistory(dish: PreparedDishSummary): void {
    const requestId = ++preparedDishHistoryRequestId.current;
    if (preparedDishHistory?.preparationId === dish.preparationId && !preparedDishHistory.error) {
      setPreparedDishHistory(null);
      return;
    }
    const cookLoadId = cookScreenLoadId.current;
    setPreparedDishHistory({ preparationId: dish.preparationId, detail: null, loading: true, error: null });
    void fetchPreparedDish(dish.preparationId).then(
      (detail) => {
        if (requestId !== preparedDishHistoryRequestId.current ||
            cookLoadId !== cookScreenLoadId.current || screenRef.current !== "cook") return;
        setPreparedDishHistory({ preparationId: dish.preparationId, detail, loading: false, error: null });
      },
      (error: unknown) => {
        if (requestId !== preparedDishHistoryRequestId.current ||
            cookLoadId !== cookScreenLoadId.current || screenRef.current !== "cook") return;
        setPreparedDishHistory({
          preparationId: dish.preparationId,
          detail: null,
          loading: false,
          error: error instanceof Error ? error.message : "Could not load prepared dish history.",
        });
      },
    );
  }

  function cookPreviewedRecipe(
    preview: RecipePreview,
    inputs: RecipeCookInput[],
    overrides?: RecipeBatchIngredientOverride[],
  ): void {
    void actionFeedback.runBusy(async () => {
      const command: PreparationCommand = {
        action: "cook",
        recipeId: preview.recipe.id,
        recipeVersion: preview.recipe.version,
        request: {
          operationId: operationId("recipe-cook"),
          eventAt: new Date().toISOString(),
          servings: preview.servings,
          ...(overrides ? { overrides } : {}),
          inputs,
          output: {
            displayName: preview.recipe.name,
            quantity: preview.servings,
            unit: "piece",
          },
        },
      };
      if (!await submitPreparationCommand(command)) return;
      // Invalidate the consumed preview before optional reads, so a failed read
      // cannot cause a second cook based on the old selection.
      setRecipePreview(null);
      let refreshed: RecipePreview | undefined;
      const generation = preparationReadGeneration.current;
      try {
        await household?.refreshRemote();
        refreshed = await previewRecipeVersion(command.recipeId, command.recipeVersion, command.request.servings);
      } catch {
        // The cook committed. Keep the consumed preview cleared.
      }
      if (generation !== preparationReadGeneration.current) return;
      if (refreshed) setRecipePreview(refreshed);
      startSuggestions(recipes, refreshed);
      actionFeedback.setMessage(
        `Cooked ${preview.recipe.name}.${refreshed ? "" : " Recipe previews need refresh."}`,
      );
    });
  }

  async function checkShoppingRecovery(): Promise<boolean> {
    if (!db) throw new Error("Kitchen data is still loading.");
    while (true) {
      const generation = shoppingGeneration.current;
      const queued = await unresolvedOutbox(db, access);
      if (generation !== shoppingGeneration.current) continue;
      const needsRecovery = queued.some(row => row.kind === "shopping_command");
      setShoppingRecoveryNeeded(needsRecovery);
      setDuplicateShoppingAdd(queued.find(isDuplicateShoppingAddFailure) ?? null);
      return needsRecovery;
    }
  }

  async function submitShoppingCommand(command: ShoppingCommand): Promise<boolean> {
    if (!db || !household) throw new Error("Kitchen data is still loading.");
    const { operationId: id, eventAt } = command.request;
    await enqueueOperation(db, access, { operationId: id, kind: "shopping_command", payload: command, eventAt });
    shoppingGeneration.current += 1;
    await checkShoppingRecovery();
    await household.refreshLocal();
    const dispatched = await household.replayThroughOperation(id);
    await household.refreshLocal();
    if (!dispatched) {
      const remaining = await outboxOperation(db, access, id);
      if (!remaining) {
        await checkShoppingRecovery();
        if (shoppingAppliedRef.current === id) return true;
        setShoppingReady(false);
        actionFeedback.setMessage("Queued change is no longer present. Reopen Shopping to check current server state.");
        return false;
      }
      await checkShoppingRecovery();
      actionFeedback.setMessage(isDuplicateShoppingAddFailure(remaining)
        ? "This product is already on the household Shopping list. Keep the existing item to continue."
        : remaining.state === "failed"
          ? "Shopping change needs review. Open queued changes in Kitchen."
          : "Shopping change is queued. Retry it in Shopping or open Kitchen to check its status.");
      return false;
    }
    if (dispatched.kind !== "shopping_command") throw new Error("Unexpected shopping replay result");
    await checkShoppingRecovery();
    return true;
  }

  function addPreviewedRecipeToShopping(
    preview: RecipePreview,
    overrides?: RecipeBatchIngredientOverride[],
  ): void {
    void shoppingActions.addRecipe(preview, overrides);
  }

  function recordPreparedDishMeal(
    dish: PreparedDishSummary,
    quantity: number,
    meal: PreparedDishMealDraft,
  ): void {
    void actionFeedback.runBusy(async () => {
      if (!await submitPreparationCommand({
        action: "eat",
        preparationId: dish.preparationId,
        request: {
          operationId: operationId("prepared-dish-eat"),
          expectedRemaining: dish.remaining,
          quantity,
          unit: dish.unit,
          ...(meal.memberId ? { memberId: meal.memberId } : {}),
          eventAt: meal.eventAt ?? new Date().toISOString(),
        },
      })) return;
      await household?.refreshRemote().catch(() => undefined);
      startSuggestions(recipes);
      actionFeedback.setMessage(
        `Recorded ${quantity} ${dish.unit} eaten from ${dish.outputProductName}.`,
      );
    });
  }

  function closeActivePreparedDish(dish: PreparedDishSummary): void {
    void actionFeedback.runBusy(async () => {
      if (!await submitPreparationCommand({
        action: "close",
        preparationId: dish.preparationId,
        request: {
          operationId: operationId("prepared-dish-close"),
          expectedRemaining: dish.remaining,
          eventAt: new Date().toISOString(),
        },
      })) return;
      await household?.refreshRemote().catch(() => undefined);
      startSuggestions(recipes);
      actionFeedback.setMessage(
        `Closed ${dish.outputProductName} and discarded the remainder.`,
      );
    });
  }

  function freezeActivePreparedDish(dish: PreparedDishSummary): void {
    void actionFeedback.runBusy(async () => {
      if (!await submitPreparationCommand({
        action: "freeze",
        preparationId: dish.preparationId,
        request: {
          operationId: operationId("prepared-dish-freeze"),
          expectedRemaining: dish.remaining,
          eventAt: new Date().toISOString(),
        },
      })) return;
      await household?.refreshRemote().catch(() => undefined);
      actionFeedback.setMessage(`Moved ${dish.outputProductName} to the freezer.`);
    });
  }

  if (screen === "cook") {
    return <CookScreen
      pantry={householdState.pantry}
      movements={[...householdState.movements, ...olderMovementHistory.movements]}
      olderRecordedUseAvailable={householdState.movements.length >= 100 && olderMovementHistory.nextBeforeMovementId !== null}
      olderRecordedUseLoading={olderMovementHistory.loading}
      olderRecordedUseError={olderMovementHistory.error}
      olderRecordedUseCount={olderMovementHistory.movements.length}
      onLoadOlderRecordedUse={loadOlderHouseholdMovements}
      recipes={recipes}
      recipeSuggestions={recipeSuggestions}
      pantryPending={pantryPending}
      lotReview={inventoryActions ? {
        onSavePrintedExpiry: inventoryActions.savePrintedExpiry,
        onApplyCorrection: inventoryActions.applyStockCorrection,
        onAssessFreshness: inventoryActions.assessLotFreshness,
      } : undefined}
      focusLotId={cookFocus.lotId}
      focusProductId={cookFocus.productId}
      onClearFocus={() => setCookFocus({})}
      checkingRecipes={checkingRecipes}
      failedRecipeIds={checkingRecipes ? [] : recipes.filter(recipe => !recipeSuggestions.some(item =>
        item.recipe.id === recipe.id && item.recipe.version === recipe.version)).map(recipe => recipe.id)}
      preparedDishes={preparedDishes}
      completedDishesHasMore={completedDishesNextCursor !== null}
      completedDishesLoading={completedDishesPageLoading}
      completedDishesError={completedDishesPageError}
      completedDishesSearch={completedDishesSearch}
      onSearchCompletedDishes={searchCompletedDishes}
      onLoadMoreCompletedDishes={loadMoreCompletedDishes}
      preparedDishHistory={preparedDishHistory}
      preparationRecoveryNeeded={preparationRecoveryNeeded}
      shoppingRecoveryNeeded={shoppingRecoveryNeeded}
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
      onLoadRecipeForEdit={(recipe) => fetchRecipeVersion(recipe.id, recipe.version)}
      onLoadRecipeVersions={fetchRecipeVersions}
      onPreviewRecipe={previewSavedRecipe}
      onAddMissingToShopping={addPreviewedRecipeToShopping}
      onCookRecipe={cookPreviewedRecipe}
      onEatPreparedDish={recordPreparedDishMeal}
      onClosePreparedDish={closeActivePreparedDish}
      onFreezePreparedDish={freezeActivePreparedDish}
      onRelocatePreparedDishLot={(lot, location) => void inventoryActions?.relocateLot(lot, location)}
      onViewPreparedDishHistory={viewPreparedDishHistory}
      onRefreshCook={refreshCookScreen}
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
      onAddFoundItem={addActiveStocktakeFoundItem}
      onRemoveFoundItem={removeActiveStocktakeFoundItem}
      onUpdateFoundItem={updateActiveStocktakeFoundItem}
      onRenameFoundItem={renameActiveStocktakeFoundItem}
      onRelocateFoundItem={relocateActiveStocktakeFoundItem}
      onLinkFoundItem={linkActiveStocktakeFoundItem}
      products={householdState.products}
      nextFoundItemId={() => operationId("stocktake-found")}
      onChooseObservation={(viewType, reanalyze) => void stocktakeObservationActions.chooseObservation(viewType, reanalyze)}
      onTakeObservation={(viewType, reanalyze) => void stocktakeObservationActions.takeObservation(viewType, reanalyze)}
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
      capturePanel={Platform.OS === "android" ? capturePackagePanel : undefined}
      onSaveManualField={saveManualProductFact}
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
      savedOffline={receiptState.cachedReview}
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
      onPollRecoveryEvidence={(signal) => receiptReviewActions
        ? receiptReviewActions.pollRecoveryEvidence(signal)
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
      onVerifyPrices={receiptReviewActions?.verifyPrices}
      onSaveReviewedAmount={(line, paidMinor, textEntryCharacters, reviewedRole) => receiptReviewActions
        ? receiptReviewActions.saveReviewedAmount(line, paidMinor, textEntryCharacters, reviewedRole)
        : Promise.resolve()}
      onSaveReviewedQuantity={(line, correction, reviewRevision) => receiptReviewActions
        ? receiptReviewActions.saveReviewedQuantity(line, correction, reviewRevision)
        : Promise.resolve(false)}
      onSavePrintedTotal={(printedTotalMinor, textEntryCharacters) => receiptReviewActions
        ? receiptReviewActions.savePrintedTotal(printedTotalMinor, textEntryCharacters)
        : Promise.resolve()}
      onSavePurchaseDate={(purchasedAt) => receiptReviewActions
        ? receiptReviewActions.savePurchaseDate(purchasedAt)
        : Promise.resolve()}
      onDecideDuplicate={(action) => receiptReviewActions?.decideDuplicate(action)}
      onRecoverConfirmation={() => receiptReviewActions?.recoverConfirmation()}
      onConfirmPurchase={() => receiptReviewActions?.confirmPurchase()}
      onRefreshReview={() => receiptReviewActions?.resumeReview()}
      onRestoreSource={() => receiptMediaActions?.chooseReceiptReplacement()}
      onBack={() => setScreen("kitchen")}
    />;
  }

  if (screen === "intake") {
    return <ReceiptIntakeScreen
      session={receiptState.session}
      originalMissing={Boolean(receiptState.session && receiptOriginalDigest(receiptState.session.source_uri)
        && !retainedReceiptSourceAvailable(receiptState.session.source_uri + ".heic"))}
      sourceAvailable={receiptSourceAvailable}
      busy={actionFeedback.busy}
      databaseReady={Boolean(db)}
      message={actionFeedback.message}
      error={actionFeedback.error}
      onAnalyze={(purchaseDay) => receiptMediaActions?.analyzeReceipt(purchaseDay)}
      onSubmitManual={(evidence) => receiptMediaActions?.submitManualPurchase(evidence)}
      onCheckManualRecovery={() => receiptMediaActions?.checkManualRecovery() ?? Promise.resolve(null)}
      onRetryManual={() => receiptState.session?.server_draft_id ? receiptReviewActions?.resumeReview() : receiptMediaActions?.retryManualPurchase()}
      onTakePhoto={() => receiptMediaActions?.takeReceipt()}
      onChooseImage={() => receiptMediaActions?.chooseReceipt()}
      onRestoreSource={() => receiptMediaActions?.chooseReceiptReplacement()}
      onBack={() => setScreen("kitchen")}
      showLocalOcrQa={process.env.EXPO_PUBLIC_RECEIPT_OCR_QA === "1"}
      onPreviewLocalOcr={recognizePrivateReceiptImage}
      onCheckLocalLabel={recognizePrivateReceiptLabel}
      nativeReceiptSubmissionEnabled={nativeReceiptSubmissionEnabled}
    />;
  }

  if (screen === "history") {
    return <HistoryScreen
      matchingMetrics={null}
      purchases={purchaseHistoryPage.purchases ?? householdState.purchases}
      purchaseSnapshotGeneration={purchaseSnapshotGeneration.current}
      olderPurchasesAvailable={typeof purchaseHistoryPage.nextBeforePurchaseId === "string"}
      olderPurchasesLoading={purchaseHistoryPage.loading && purchaseHistoryPage.nextBeforePurchaseId !== undefined}
      olderPurchasesError={purchaseHistoryPage.nextBeforePurchaseId !== undefined ? purchaseHistoryPage.error : null}
      onLoadOlderPurchases={loadOlderPurchaseHistory}
      initialPurchasesLoading={purchaseHistoryPage.loading && purchaseHistoryPage.nextBeforePurchaseId === undefined}
      initialPurchasesError={purchaseHistoryPage.nextBeforePurchaseId === undefined ? purchaseHistoryPage.error : null}
      onRetryInitialPurchases={loadInitialPurchaseHistory}
      prices={householdState.prices}
      olderPricesAvailable={typeof priceHistoryPage.nextBeforePriceId === "string"}
      olderPricesLoading={priceHistoryPage.loading && priceHistoryPage.nextBeforePriceId !== undefined}
      olderPricesError={priceHistoryPage.nextBeforePriceId !== undefined ? priceHistoryPage.error : null}
      onLoadOlderPrices={loadOlderPriceHistory}
      initialPricesLoading={priceHistoryPage.loading && priceHistoryPage.nextBeforePriceId === undefined}
      initialPricesError={priceHistoryPage.nextBeforePriceId === undefined ? priceHistoryPage.error : null}
      onRetryInitialPrices={loadInitialPriceHistory}
      movements={[...householdState.movements, ...olderMovementHistory.movements]}
      olderMovementsAvailable={householdState.movements.length >= 100 && olderMovementHistory.nextBeforeMovementId !== null}
      olderMovementsLoading={olderMovementHistory.loading}
      olderMovementsError={olderMovementHistory.error}
      olderMovementsCount={olderMovementHistory.movements.length}
      onLoadOlderMovements={loadOlderHouseholdMovements}
      lotFocus={historyLotFocus}
      focusedMovements={lotMovementHistory && historyLotFocus
        && lotMovementHistory.lotId === historyLotFocus.lotId
        && !(lotMovementHistory.error && lotMovementHistory.movements.length === 0)
        ? lotMovementHistory.movements : undefined}
      focusedMovementsLoading={lotMovementHistory?.loading}
      focusedMovementsError={lotMovementHistory?.error}
      nextLotMovementCursor={lotMovementHistory?.nextBeforeMovementId}
      onLoadOlderLotMovements={() => {
        if (lotMovementHistory && !lotMovementHistory.loading) {
          loadLotMovementPage(lotMovementHistory.lotId, lotMovementHistory.nextBeforeMovementId);
        }
      }}
      onShowAllHistory={() => {
        ++lotMovementRequestId.current;
        setLotMovementHistory(null);
        setHistoryLotFocus(null);
      }}
      shoppingIntents={shoppingIntents}
      linkedMovementIds={historyLinkedMovementIds}
      replacementLinksError={historyLinksError}
      onRetryReplacementLinks={() => void loadHistoryReplacementLinks()}
      busy={actionFeedback.busy}
      message={actionFeedback.message}
      error={shoppingRecoveryNeeded
        ? "Shopping has queued changes. Review them in Kitchen before adding replacements."
        : actionFeedback.error}
      onAddReplacement={shoppingRecoveryNeeded ? undefined : (movementId) => {
        setHistoryLinkedMovementIds(null);
        void shoppingActions.addFromDepletion(movementId).then(() => {
          if (screenRef.current === "history") void loadHistoryReplacementLinks();
        });
      }}
      onBack={() => {
        ++purchaseHistoryRequestId.current;
        purchaseHistoryLoadingRef.current = false;
        ++historyLinksRequestId.current;
        ++lotMovementRequestId.current;
        ++priceHistoryPageRequestId.current;
        priceHistoryPageLoadingRef.current = false;
        setLotMovementHistory(null);
        setScreen("kitchen");
      }}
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
      authenticated={props.identity.kind === "session"}
      canLeaveNow={async () => {
        if (!db || receiptState.session || transferImportAttempt || householdState.pending || householdState.failedQueued) return false;
        // Screen state can lag SQLite during startup or after a background sync.
        const [receipt, importing, exporting] = await Promise.all([
          activeReceiptSession(db, access),
          readHouseholdTransferImportAttempt(db, access),
          readHouseholdTransferExportAttempt(db, access),
        ]);
        if (receipt || importing || exporting) return false;
        const queued = await unresolvedOutbox(db, access);
        return queued.length === 0 && !sessionTransitioningRef.current && screenRef.current === "transfer";
      }}
      onLeft={() => endAuthenticatedSession(null, false)}
      memberId={access.memberId}
      expiresAt={props.identity.kind === "session" ? props.identity.session.expiresAt : undefined}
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
      currentMemberId={access.memberId}
      pantry={householdState.pantry}
      products={householdState.products}
      prices={householdState.prices}
      rules={minimumStockRules}
      intents={shoppingIntents}
      recurringSuggestions={recurringShoppingSuggestions}
      recoveryNeeded={shoppingRecoveryNeeded}
      duplicateAddFailed={Boolean(duplicateShoppingAdd)}
      ready={shoppingReady}
      pendingChanges={householdState.pending}
      busy={actionFeedback.busy}
      message={actionFeedback.message}
      error={actionFeedback.error}
      onAddProduct={(productId, quantity, note) => shoppingActions.add(productId, quantity, note)}
      onCreateProduct={(displayName) => void actionFeedback.runBusy(async () => {
        if (!household) throw new Error("Kitchen data is still loading.");
        const product = await createManualProduct(displayName);
        await household.refreshRemote();
        actionFeedback.setMessage(`Created ${product.displayName}. Tap Add to place it on your shopping list.`);
      })}
      onCreateAndAddProduct={(displayName, quantity, note) => void actionFeedback.runBusy(async () => {
        if (!household) throw new Error("Kitchen data is still loading.");
        const product = await createManualProduct(displayName);
        await household.refreshRemote();
        await shoppingActions.submitAdd(product.id, quantity, note);
      })}
      onFindBarcode={importShoppingBarcode}
      onFindAndAddBarcode={(barcode, quantity, note) => importShoppingBarcode(barcode, { quantity, note })}
      onSearchExternalProducts={async (query) => (await searchOpenFoodFactsProducts(query)).products}
      onResolve={(intentId, resolution) => void shoppingActions.resolve(intentId, resolution)}
      onEdit={(intentId, expectedUpdatedAt, quantity, note) => void shoppingActions.edit(intentId, expectedUpdatedAt, quantity, note)}
      onSave={(productId, unit, minimum, target) => void shoppingActions.save(productId, unit, minimum, target)}
      onRemove={(productId) => void shoppingActions.remove(productId)}
      onRefresh={() => void shoppingActions.refresh()}
      onLoadResolved={() => fetchShoppingIntents(true)}
      onRetryQueuedChanges={() => void queuedChangesActions?.retryQueuedChanges()}
      onKeepExistingItem={() => void actionFeedback.runBusy(async () => {
        if (!duplicateShoppingAdd || !queuedChangesActions) return;
        await queuedChangesActions.discardFailedQueuedChange(duplicateShoppingAdd);
        if (!await checkShoppingRecovery()) await shoppingActions.load();
      })}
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
    onShowHistory={() => openHistoryScreen()}
    onShowLotHistory={(item) => openHistoryScreen(item)}
    onShowStatistics={openStatisticsScreen}
    onShowTransfer={() => setScreen("transfer")}
    onLogOut={props.identity.kind === "session" ? () => void logOut() : undefined}
    onShowCook={() => openCookScreen()}
    onShowCookForLot={item => openCookScreen({ lotId: item.lotId })}
    onShowCookForProduct={item => openCookScreen({ productId: item.productId })}
    onShowRestock={() => {
      setShoppingReady(false);
      setScreen("restock");
      void shoppingActions.load();
    }}
    onAddPurchase={() => setScreen("intake")}
    onTakeReceipt={() => receiptMediaActions?.takeReceipt()}
    onChooseReceipt={() => receiptMediaActions?.chooseReceipt()}
    onResumeReview={() => receiptReviewActions?.resumeReview()}
    onResumeStocktake={() => setScreen("stocktake")}
    onStartStocktake={(locationScope) => void stocktakeActions?.start(locationScope)}
    onDiscardFailedChange={(row) => void queuedChangesActions?.discardFailedQueuedChange(row)}
    onOpenProductDetail={(productId) => openProductDetail(productId, "kitchen")}
    onStockAction={(item, kind, amount, evidence) => void inventoryActions?.applyStockAction(item, kind, amount, evidence)}
    onRelocateLot={(item, location) => void inventoryActions?.relocateLot(item, location)}
    onMarkOpened={(item) => void inventoryActions?.markLotOpened(item)}
    onExpiryInputChange={inventoryUiState.updateExpiryInput}
    onSavePrintedExpiry={(item, date, labelType) => void inventoryActions?.savePrintedExpiry(item, date, labelType)}
    onAssessFreshness={(item, assessment, note) => void inventoryActions?.assessLotFreshness(item, assessment, note)}
    onCorrectionInputChange={inventoryUiState.updateCorrectionInput}
    onApplyCorrection={(item, correctedRemaining) => void inventoryActions?.applyStockCorrection(item, correctedRemaining)}
    onUndoLast={() => void inventoryActions?.undoLast()}
    onRetryQueuedChanges={() => void queuedChangesActions?.retryQueuedChanges()}
    onSyncHousehold={() => void queuedChangesActions?.syncHouseholdNow()}
  />;
}
