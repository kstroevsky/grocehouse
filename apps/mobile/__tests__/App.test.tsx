import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { eur, type ReceiptLineCandidate, type StocktakeSession } from "@groceries/domain";
import { useCameraPermissions } from "expo-camera";
import { useState } from "react";
import { BackHandler } from "react-native";
import App from "../App";
import { CookScreen } from "../src/screens/cookScreen";
import * as productsApi from "../src/api/products";
import {
  closePreparedDish,
  cookRecipeVersion,
  createShoppingIntent,
  createRecipeShoppingIntents,
  eatPreparedDish,
  freezePreparedDish,
  fetchHouseholdMembers,
  endHouseholdMembership,
  fetchHouseholdStatistics,
  fetchPriceHistoryPage,
  fetchPurchaseHistoryPage,
  fetchOlderPrices,
  fetchPantry,
  fetchPreparedDishes,
  fetchCompletedPreparedDishPage,
  fetchRecipeVersion,
  fetchRecipeVersions,
  fetchRecipeVersionGraph,
  fetchRecipes,
  fetchShoppingIntents,
  fetchMinimumStockRules,
  previewRecipeVersion,
  refreshMinimumStockSuggestions,
  saveMinimumStockRule,
  saveRecipeVersion,
  ApiRequestError,
  type MovementItem,
  type PantryItem,
  type PriceHistoryItem,
  type PreparedDishSummary,
  type ProductDetail,
  type ReviewDraft,
  type ShoppingIntent,
} from "../src/api";
import { createMobileHouseholdLifecycle } from "../src/household/mobileHouseholdLifecycle";
import { createMobileHouseholdRuntime } from "../src/household/mobileHouseholdRuntime";
import {
  clearMobileSession,
  forgetPendingJoin,
  installMobileSession,
  joinHousehold,
  previewInvitation,
  loadMobileSession,
  revokeAndClearMobileSession,
} from "../src/household/mobileSession";
import {
  rejectActiveMobileSession,
} from "../src/household/requestIdentity";
import {
  exportHouseholdTransferArchive,
  importHouseholdTransferArchive,
  type HouseholdTransferImportAttempt,
} from "../src/household/mobileHouseholdTransfer";
import { useMobileHouseholdState } from "../src/household/mobileHouseholdState";
import { createMobileInventoryActions } from "../src/inventory/mobileInventory";
import { useMobileInventoryUiState } from "../src/inventory/mobileInventoryUiState";
import {
  activeReceiptSession,
  clearHouseholdTransferImportAttempt,
  enqueueOperation,
  outboxOperation,
  unresolvedOutbox,
  readHouseholdTransferExportAttempt,
  readHouseholdTransferImportAttempt,
  restoreHouseholdTransferPendingOutbox,
  saveHouseholdTransferImportAttempt,
  snapshotHouseholdTransferPendingOutbox,
} from "../src/localDb";
import type { OutboxRow } from "../src/localDb/outboxStore";
import { dispatchOutboxOperation, replayFailureState, serializeOutboxPayload } from "../src/offline/outbox";
import type { ReconciledShoppingState } from "../src/offline/outboxReplayApplication";
import { createMobileReplayTransport } from "../src/offline/outboxReplay";
import type { ReceiptSessionRow } from "../src/localDb/receiptSessions";
import { createMobileQueuedChangesActions } from "../src/offline/mobileQueuedChanges";
import { useProductWorkflow } from "../src/products/productWorkflow";
import { createMobileReceiptRuntime } from "../src/receipts/mobileReceiptRuntime";
import { useMobileReceiptState } from "../src/receipts/mobileReceiptState";
import { useReceiptReviewUiState } from "../src/receipts/review/receiptReviewUiState";
import { createMobileStocktakeActions } from "../src/stocktake/mobileStocktake";
import { useMobileActionFeedback } from "../src/ui/mobileActionFeedback";

jest.mock("../src/household/mobileHouseholdLifecycle", () => ({ createMobileHouseholdLifecycle: jest.fn() }));
jest.mock("../src/household/mobileSession", () => ({
  clearMobileSession: jest.fn(),
  forgetPendingJoin: jest.fn(),
  installMobileSession: jest.fn(),
  joinHousehold: jest.fn(),
  previewInvitation: jest.fn(),
  loadMobileSession: jest.fn(),
  revokeAndClearMobileSession: jest.fn(),
}));
jest.mock("../src/api/recipes", () => ({
  cookRecipeVersion: jest.fn(),
  fetchRecipeVersion: jest.fn(),
  fetchRecipeVersions: jest.fn(),
  fetchRecipeVersionGraph: jest.fn(),
  fetchRecipes: jest.fn(),
  previewRecipeVersion: jest.fn(),
  saveRecipeVersion: jest.fn(),
}));
jest.mock("../src/api/shopping", () => ({
  createRecipeShoppingIntents: jest.fn(),
  createDepletionShoppingIntent: jest.fn(),
  createShoppingIntent: jest.fn(),
  fetchMinimumStockRules: jest.fn(async () => []),
  fetchRecurringShoppingSuggestions: jest.fn(async () => []),
  fetchShoppingIntents: jest.fn(),
  refreshMinimumStockSuggestions: jest.fn(),
  removeMinimumStockRule: jest.fn(),
  resolveShoppingIntent: jest.fn(),
  saveMinimumStockRule: jest.fn(),
}));
jest.mock("../src/api/household", () => ({
  fetchHouseholdMembers: jest.fn(),
  endHouseholdMembership: jest.fn(),
}));
jest.mock("../src/api/inventory", () => ({
  fetchHouseholdStatistics: jest.fn(),
  fetchPantry: jest.fn(),
  fetchPriceHistoryPage: jest.fn(),
  fetchPurchaseHistoryPage: jest.fn(),
  fetchOlderPrices: jest.fn(),
}));
jest.mock("../src/api/preparations", () => ({
  closePreparedDish: jest.fn(),
  eatPreparedDish: jest.fn(),
  fetchPreparedDishes: jest.fn(),
  fetchCompletedPreparedDishPage: jest.fn(),
  freezePreparedDish: jest.fn(),
}));
jest.mock("../src/household/mobileHouseholdRuntime", () => ({ createMobileHouseholdRuntime: jest.fn() }));
jest.mock("../src/household/mobileHouseholdTransfer", () => ({
  exportHouseholdTransferArchive: jest.fn(),
  importHouseholdTransferArchive: jest.fn(),
}));
jest.mock("../src/localDb", () => ({
  activeReceiptSession: jest.fn(),
  clearHouseholdTransferImportAttempt: jest.fn(),
  enqueueOperation: jest.fn(),
  outboxOperation: jest.fn(),
  unresolvedOutbox: jest.fn(),
  readHouseholdTransferImportAttempt: jest.fn(),
  readHouseholdTransferExportAttempt: jest.fn(),
  recoverInterruptedOperations: jest.fn(),
  restoreHouseholdTransferPendingOutbox: jest.fn(),
  saveHouseholdTransferImportAttempt: jest.fn(),
  saveHouseholdTransferExportAttempt: jest.fn(),
  snapshotHouseholdTransferPendingOutbox: jest.fn(),
}));
jest.mock("../src/household/mobileHouseholdState", () => ({ useMobileHouseholdState: jest.fn() }));
jest.mock("../src/inventory/mobileInventory", () => ({ createMobileInventoryActions: jest.fn() }));
jest.mock("../src/inventory/mobileInventoryUiState", () => ({ useMobileInventoryUiState: jest.fn() }));
jest.mock("../src/offline/mobileQueuedChanges", () => ({ createMobileQueuedChangesActions: jest.fn() }));
jest.mock("../src/products/productWorkflow", () => ({ useProductWorkflow: jest.fn() }));
jest.mock("../src/receipts/intake/receiptSource", () => ({
  matchesAcceptedReceiptSource: jest.fn(() => true),
  normalizeReceiptImageSource: jest.fn(async (source: { uri: string; originalName: string }) => source),
  releaseNormalizedReceiptImageSource: jest.fn(),
  releaseReceiptSource: jest.fn(),
  retainReceiptSource: jest.fn((source: { uri: string; name: string }) => source),
  retainedReceiptSourceAvailable: jest.fn(() => true),
}));
jest.mock("../src/receipts/intake/recoveryMedia", () => ({
  releaseRecoveryPhotoSource: jest.fn(),
  retainRecoveryPhotoSource: jest.fn((source: { uri: string; originalName: string }) => source),
  retainedRecoveryPhotoSourceAvailable: jest.fn(() => true),
}));
jest.mock("../src/receipts/mobileReceiptRuntime", () => ({ createMobileReceiptRuntime: jest.fn() }));
jest.mock("../src/receipts/mobileReceiptState", () => ({ useMobileReceiptState: jest.fn() }));
jest.mock("../src/receipts/review/receiptReviewUiState", () => ({ useReceiptReviewUiState: jest.fn() }));
jest.mock("../src/stocktake/mobileStocktake", () => ({ createMobileStocktakeActions: jest.fn() }));
jest.mock("../src/ui/mobileActionFeedback", () => ({ useMobileActionFeedback: jest.fn() }));

jest.mock("expo-camera", () => {
  const React = require("react");
  const { View } = require("react-native");
  return {
    CameraView: (props: object) => React.createElement(View, { ...props, testID: "barcode-camera" }),
    useCameraPermissions: jest.fn(),
  };
});

let hardwareBackHandlers: Array<Parameters<typeof BackHandler.addEventListener>[1]> = [];
const invalidateProductRequests = jest.fn();
const refreshLocal = jest.fn(async () => {});
const refreshRemote = jest.fn(async () => {});
const setActionMessage = jest.fn();

const pantryItem: PantryItem = {
  lotId: "lot-milk",
  productId: "product-milk",
  displayName: "Whole milk",
  remaining: 3,
  acquired: 3,
  unit: "piece",
};

const preparedDish: PreparedDishSummary = {
  preparationId: "preparation-app",
  recipeId: "recipe-app",
  recipeVersion: 1,
  recipeName: "Pantry bowl",
  servings: 1,
  status: "exact",
  outputProductId: "prepared-product",
  outputProductName: "Pantry bowl",
  outputLotId: "prepared-lot",
  outputQuantity: 1,
  unit: "piece",
  remaining: 1,
  eaten: 0,
  location: "fridge",
  preparedAt: "2026-11-25T20:00:00.000Z",
  preparedByMemberId: "member-app",
  active: true,
  explicitlyClosed: false,
};

const stocktake: StocktakeSession = {
  id: "stocktake-app",
  state: "open",
  createdAt: "2026-11-24T08:00:00.000Z",
  items: [{
    id: "stocktake-item-milk",
    lotId: pantryItem.lotId,
    productId: pantryItem.productId,
    displayName: pantryItem.displayName,
    expectedRemaining: pantryItem.remaining,
    unit: pantryItem.unit,
    state: "unseen",
  }],
};

const receiptSession: ReceiptSessionRow = {
  id: "receipt-session-app",
  source_uri: "file:///receipt.jpg",
  source_name: "receipt.jpg",
  fixture_id: null,
  server_draft_id: "draft-app",
  status: "review",
  confirm_operation_id: null,
  updated_at: "2026-11-24T08:00:00.000Z",
};

function receiptDraft(): ReviewDraft {
  const line: ReceiptLineCandidate = {
    id: "line-milk",
    sequence: 1,
    rawText: "Whole milk",
    role: "stock",
    paidAmount: eur(199),
    productId: pantryItem.productId,
    acquisitionQuantity: { value: 1, unit: "piece" },
    priceBasis: { kind: "line", paid: eur(199) },
  };
  return {
    id: "draft-app",
    storeName: "Test Market",
    purchasedAt: "2026-11-24T08:00:00.000Z",
    currency: "EUR",
    printedTotal: eur(199),
    parser: { provider: "test", version: "1" },
    lines: [line],
    duplicateReview: { state: "clear" },
    status: "review",
    reviewRevision: 1,
    productMatchRevision: 1,
  };
}

function productDetail(): ProductDetail {
  return {
    product: {
      id: pantryItem.productId,
      kind: "packaged",
      displayName: pantryItem.displayName,
      barcode: "4006381333931",
    },
    publicPrices: [],
    fields: [],
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(fetchPriceHistoryPage).mockResolvedValue({ prices: [] });
  jest.mocked(fetchPurchaseHistoryPage).mockResolvedValue({ purchases: [] });
  jest.mocked(fetchOlderPrices).mockResolvedValue({ prices: [] });
  const preparationQueue = new Map<string, OutboxRow>();
  jest.mocked(fetchPantry).mockResolvedValue([pantryItem]);
  jest.mocked(enqueueOperation).mockImplementation(async (_db, _access, args) => {
    if ([...preparationQueue.values()].some(row => row.kind === args.kind)) throw new Error("Resolve queued change");
    const serialized = serializeOutboxPayload(args.payload);
    const row: OutboxRow = {
      operation_id: args.operationId, kind: args.kind,
      payload_json: serialized.payloadJson, payload_hash: serialized.payloadHash,
      event_at: args.eventAt ?? new Date().toISOString(), state: "pending", attempts: 0,
      last_error: null, next_retry_at: null,
    };
    preparationQueue.set(row.operation_id, row);
    return row;
  });
  jest.mocked(outboxOperation).mockImplementation(async (_db, _access, id) => preparationQueue.get(id) ?? null);
  jest.mocked(unresolvedOutbox).mockImplementation(async () => [...preparationQueue.values()]);
  hardwareBackHandlers = [];
  jest.mocked(activeReceiptSession).mockResolvedValue(null);
  jest.mocked(readHouseholdTransferImportAttempt).mockResolvedValue(null);
  jest.mocked(readHouseholdTransferExportAttempt).mockResolvedValue(null);
  jest.mocked(restoreHouseholdTransferPendingOutbox).mockResolvedValue({ inserted: 0, existing: 0 });
  jest.mocked(saveHouseholdTransferImportAttempt).mockResolvedValue(undefined);
  jest.mocked(clearHouseholdTransferImportAttempt).mockResolvedValue(undefined);
  jest.mocked(snapshotHouseholdTransferPendingOutbox).mockResolvedValue([]);
  jest.mocked(exportHouseholdTransferArchive).mockResolvedValue({
    fileName: "grocehouse-household-test.json",
    fileUri: "file:///exports/grocehouse-household-test.json",
    sizeBytes: 1_024,
    sha256: "b".repeat(64),
  });
  jest.mocked(importHouseholdTransferArchive).mockResolvedValue(null);
  jest.mocked(createRecipeShoppingIntents).mockResolvedValue([]);
  jest.mocked(fetchShoppingIntents).mockResolvedValue([]);
  jest.mocked(fetchRecipes).mockResolvedValue([
    {
      id: "mobile:Pantry recipe",
      version: 3,
      name: "Pantry recipe",
      servings: 1,
    },
    {
      id: "recipe-app",
      version: 1,
      name: "Pantry bowl",
      servings: 1,
    },
  ]);
  jest.mocked(fetchRecipeVersions).mockResolvedValue([
    { id: "recipe-app", version: 2, name: "Pantry bowl revised", servings: 2 },
    { id: "recipe-app", version: 1, name: "Pantry bowl", servings: 1 },
  ]);
  jest.mocked(fetchHouseholdMembers).mockResolvedValue([
    { memberId: "member:legacy", displayName: "Current member" },
    { memberId: "member:housemate", displayName: "Housemate" },
  ]);
  jest.mocked(fetchHouseholdStatistics).mockResolvedValue({
    spending: {
      currency: "EUR",
      purchaseCount: 2,
      confirmedLineCount: 5,
      receiptTotalMinor: 4200,
      confirmedLineTotalMinor: 3900,
      receiptLineDifferenceMinor: 300,
    },
    foodUse: [{ unit: "g", quantity: 350, movementCount: 2 }],
    waste: [{ unit: "piece", quantity: 1, movementCount: 1 }],
    meals: {
      household: [{ unit: "piece", quantity: 1, mealCount: 1 }],
      members: [{
        memberId: "member:legacy",
        quantities: [{ unit: "piece", quantity: 1, mealCount: 1 }],
      }],
    },
  });
  jest.mocked(fetchPreparedDishes).mockResolvedValue([preparedDish]);
  jest.mocked(fetchCompletedPreparedDishPage).mockReset();
  jest.mocked(fetchCompletedPreparedDishPage).mockResolvedValue({ preparations: [], nextCursor: null });
  jest.mocked(fetchRecipeVersion).mockImplementation(async (recipeId, version) => ({
    id: recipeId,
    version,
    name: recipeId === "recipe-app" ? "Pantry bowl" : "Pantry recipe",
    servings: 1,
    ingredients: [{
      id: "ingredient-1",
      kind: "product",
      productId: pantryItem.productId,
      quantity: { value: 1, unit: "piece" },
    }],
  }));
  jest.mocked(fetchRecipeVersionGraph).mockImplementation(async (recipeId, version) => [
    await jest.mocked(fetchRecipeVersion)(recipeId, version),
  ]);
  jest.mocked(eatPreparedDish).mockResolvedValue({
    result: {
      mealId: "meal-app",
      preparationId: "preparation-app",
      movementId: "movement-eat-app",
      lotId: "prepared-lot",
      quantity: 0.5,
      unit: "piece",
      remaining: 0.5,
      eatenAt: "2026-11-26T00:00:00.000Z",
      memberId: "member-app",
      recordedByMemberId: "member-app",
    },
    pantry: [],
  });
  jest.mocked(closePreparedDish).mockResolvedValue({
    result: {
      closureId: "closure-app",
      preparationId: "preparation-app",
      movementId: "movement-close-app",
      lotId: "prepared-lot",
      discardedQuantity: 1,
      unit: "piece",
      remaining: 0,
      closedAt: "2026-11-26T00:05:00.000Z",
      closedByMemberId: "member-app",
    },
    pantry: [],
  });
  jest.mocked(freezePreparedDish).mockResolvedValue({
    result: {
      preparationId: "preparation-app",
      lotId: "prepared-lot",
      remaining: 1,
      unit: "piece",
      location: "freezer",
      frozenAt: "2026-11-26T00:03:00.000Z",
      frozenByMemberId: "member-app",
    },
    pantry: [],
  });
  jest.mocked(previewRecipeVersion).mockImplementation(async (recipeId, version, servings, overrides) => ({
    recipe: {
      id: recipeId,
      version,
      name: recipeId === "recipe-app" ? "Pantry bowl" : "Pantry recipe",
    },
    servings,
    availability: {
      status: "exact",
      issues: [],
      demands: [{
        ingredientPath: ["ingredient-1"],
        productId: pantryItem.productId,
        required: overrides?.find((override) => override.ingredientPath.join("/") === "ingredient-1")?.quantity
          ?? { value: 1, unit: "piece" },
        available: { value: 3, unit: "piece" },
        missing: { value: 0, unit: "piece" },
        status: "exact",
        candidateLots: [{
          lotId: pantryItem.lotId,
          remaining: { value: pantryItem.remaining, unit: pantryItem.unit, dimension: "count" },
          conversion: {
            status: "exact",
            input: { value: pantryItem.remaining, unit: pantryItem.unit },
            output: { value: pantryItem.remaining, unit: pantryItem.unit },
            path: [],
          },
        }],
        conversionGapLotIds: [],
      }],
    },
  }));
  jest.mocked(saveRecipeVersion).mockImplementation(async (recipe) => ({ recipe, created: true }));
  jest.mocked(cookRecipeVersion).mockResolvedValue({
    result: {
      preparationId: "preparation-app",
      recipeId: "recipe-app",
      recipeVersion: 1,
      servings: 1,
      status: "exact",
      output: { quantity: 1, unit: "piece" },
    },
    pantry: [],
  });
  jest.spyOn(BackHandler, "addEventListener").mockImplementation((eventName, handler) => {
    if (eventName === "hardwareBackPress") hardwareBackHandlers.push(handler);
    return {
      remove: jest.fn(() => {
        const index = hardwareBackHandlers.lastIndexOf(handler);
        if (index >= 0) hardwareBackHandlers.splice(index, 1);
      }),
    };
  });
  jest.mocked(useCameraPermissions).mockReturnValue([
    { granted: true, status: "granted", canAskAgain: false, expires: "never" } as never,
    jest.fn(async () => ({ granted: true } as never)),
    jest.fn(async () => ({ granted: true } as never)),
  ]);

  jest.mocked(useMobileHouseholdState).mockReturnValue({
    pantry: [pantryItem],
    stocktake,
    movements: [],
    purchases: [],
    prices: [],
    products: [],
    matchingMetrics: null,
    schema: "6",
    pending: 0,
    failedQueued: 0,
    failedOperations: [],
    refreshTail: { current: Promise.resolve() },
    setPantry: jest.fn(),
    setStocktake: jest.fn(),
    setMovements: jest.fn(),
    setPurchases: jest.fn(),
    setPrices: jest.fn(),
    setProducts: jest.fn(),
    setMatchingMetrics: jest.fn(),
    setSchema: jest.fn(),
    setPending: jest.fn(),
    setFailedQueued: jest.fn(),
    setFailedOperations: jest.fn(),
  });

  jest.mocked(useMobileReceiptState).mockReturnValue({
    session: receiptSession,
    draft: receiptDraft(),
    cachedReview: false,
    setCachedReview: jest.fn(),
    isCachedReview: () => false,
    confirmationNeedsRecovery: false,
    recoveryPhotos: [],
    recoveryUpload: null,
    activeSessionIdRef: { current: receiptSession.id },
    sessionGenerationRef: { current: 0 },
    sessionTransitionRef: { current: false },
    activeDraftIdRef: { current: "draft-app" },
    setActiveSession: jest.fn(),
    setActiveDraft: jest.fn(),
    updateActiveDraft: jest.fn(),
    setConfirmationNeedsRecovery: jest.fn(),
    updateRecoveryPhotos: jest.fn(),
    setRecoveryUpload: jest.fn(),
    updateRecoveryUpload: jest.fn(),
  });

  jest.mocked(useMobileActionFeedback).mockReturnValue({
    busy: false,
    message: null,
    error: null,
    setMessage: setActionMessage,
    setError: jest.fn(),
    runBusy: async (work) => {
      await work();
      return true;
    },
    reportError: jest.fn(),
  });

  jest.mocked(useReceiptReviewUiState).mockImplementation(() => {
    const [showProductMatching, setShowProductMatching] = useState(false);
    const [matchingLineId, setMatchingLineId] = useState<string | null>(null);
    const [productSearch, setProductSearch] = useState("");
    return {
      productOptions: [],
      showProductMatching,
      matchingLineId,
      productSearch,
      setMatchingLineId,
      setProductSearch,
      toggleProductMatching: () => setShowProductMatching((shown) => !shown),
      toggleMatch: (lineId) => {
        setMatchingLineId((current) => current === lineId ? null : lineId);
        setProductSearch("");
      },
    };
  });

  jest.mocked(useMobileInventoryUiState).mockReturnValue({
    correctionInputs: {},
    expiryInputs: {},
    undoableMovement: null,
    updateCorrectionInput: jest.fn(),
    updateExpiryInput: jest.fn(),
    clearCorrectionInput: jest.fn(),
    clearExpiryInput: jest.fn(),
  });

  const householdState = jest.mocked(useMobileHouseholdState)();
  const refreshQueueState = () => {
    householdState.pending = [...preparationQueue.values()].filter((row) => row.state === "pending").length;
    householdState.failedOperations = [...preparationQueue.values()].filter((row) => row.state === "failed");
    householdState.failedQueued = householdState.failedOperations.length;
  };
  let reconcilePreparation: ((dishes: PreparedDishSummary[], operationId: string) => void) | undefined;
  let reconcileShopping: ((state: ReconciledShoppingState, operationId: string) => void) | undefined;
  const replayPreparation = async (id: string) => {
    const row = preparationQueue.get(id);
    if (!row || row.state !== "pending") return null;
    try {
      const dispatched = await dispatchOutboxOperation(row, createMobileReplayTransport());
      if (dispatched.kind !== "preparation_command" && dispatched.kind !== "shopping_command") throw new Error("Unexpected operation");
      preparationQueue.delete(id);
      if (dispatched.kind === "preparation_command") {
        const result = dispatched.result as { pantry: PantryItem[]; preparedDishes: PreparedDishSummary[] };
        reconcilePreparation?.(result.preparedDishes, id);
      } else {
        reconcileShopping?.(dispatched.result as ReconciledShoppingState, id);
      }
      refreshQueueState();
      return dispatched;
    } catch (reason) {
      row.state = replayFailureState(reason);
      row.last_error = reason instanceof Error ? reason.message : String(reason);
      refreshQueueState();
      return null;
    }
  };
  jest.mocked(createMobileHouseholdRuntime).mockImplementation((_db, _access, state) => {
    reconcilePreparation = state.reconcilePreparedDishes;
    reconcileShopping = state.reconcileShopping;
    return {
    replayQueuedOperations: jest.fn(async () => ({ succeeded: 0, failed: 0 })),
    replayThroughOperation: jest.fn(replayPreparation),
    refreshLocal,
    refreshHouseholdPantry: jest.fn(async () => {}),
    refreshRemote,
    synchronizeHouseholdState: jest.fn(async () => ({ succeeded: 0, failed: 0 })),
    refreshAfterFailedOperation: jest.fn(async () => {}),
    };
  });
  jest.mocked(createMobileHouseholdLifecycle).mockImplementation((bindings) => ({
    initialize: () => {
      bindings.onDatabase({ closeAsync: jest.fn() } as never);
      return () => {};
    },
    subscribeForeground: () => () => {},
    shutdown: async () => {},
  }));

  jest.mocked(createMobileInventoryActions).mockReturnValue({
    applyStockAction: jest.fn(),
    relocateLot: jest.fn(),
    markLotOpened: jest.fn(),
    savePrintedExpiry: jest.fn(),
    assessLotFreshness: jest.fn(),
    applyStockCorrection: jest.fn(),
    undoLast: jest.fn(),
  });
  jest.mocked(createMobileQueuedChangesActions).mockReturnValue({
    discardFailedQueuedChange: jest.fn(async (row) => {
      preparationQueue.delete(row.operation_id);
      refreshQueueState();
    }),
    retryQueuedChanges: jest.fn(async () => {
      for (const id of preparationQueue.keys()) await replayPreparation(id);
    }),
    syncHouseholdNow: jest.fn(),
  });
  jest.mocked(createMobileStocktakeActions).mockReturnValue({
    start: jest.fn(),
    reviewItem: jest.fn(),
    cancel: jest.fn(),
    apply: jest.fn(),
  });

  jest.mocked(createMobileReceiptRuntime).mockImplementation((_db, _access, _household, bindings, _media) => ({
    mediaActions: {
      analyzeReceipt: jest.fn(),
      submitManualPurchase: jest.fn(),
      retryManualPurchase: jest.fn(),
      checkManualRecovery: jest.fn(),
      chooseReceipt: jest.fn(),
      takeReceipt: jest.fn(),
      chooseReceiptReplacement: jest.fn(),
      chooseRecoveryPhoto: jest.fn(),
      takeRecoveryPhoto: jest.fn(),
      submitRecoveryUpload: jest.fn(async () => false),
    },
    reviewActions: {
      refreshRecoveryEvidence: jest.fn(async () => false),
      pollRecoveryEvidence: jest.fn(async () => false),
      retryRecoveryPhotoDetection: jest.fn(async () => false),
      assignRecoveryEvidence: jest.fn(async () => false),
      rejectRecoveryEvidence: jest.fn(async () => false),
      savePrintedTotal: jest.fn(),
      savePurchaseDate: jest.fn(),
      verifyPrices: jest.fn(),
      saveReviewedAmount: jest.fn(),
      saveReviewedQuantity: jest.fn(async () => true),
      rememberProductIdentity: jest.fn(),
      rememberGenericProductIdentity: jest.fn(),
      matchProductIdentity: jest.fn(),
      lookupProductBarcode: jest.fn(),
      searchExternalProducts: jest.fn(async () => []),
      chooseExternalProduct: jest.fn(),
      importExternalProductForRecovery: jest.fn(async () => null),
      rejectProductIdentity: jest.fn(),
      decideDuplicate: jest.fn(),
      resumeReview: jest.fn(async () => bindings.setScreen("review")),
      confirmPurchase: jest.fn(),
      recoverConfirmation: jest.fn(),
    },
    loadRecoveryEvidence: jest.fn(() => undefined),
  }));

  jest.mocked(useProductWorkflow).mockImplementation((bindings) => {
    const [detail, setDetail] = useState<ProductDetail | null>(null);
    const [returnTo, setReturnTo] = useState("kitchen");
    return {
      productDetail: detail,
      productReturnScreen: returnTo,
      usdaQuery: "",
      usdaCandidates: [],
      setUsdaQuery: jest.fn(),
      setProductDetail: setDetail,
      clearProductDetail: jest.fn(),
      invalidateProductRequests: () => invalidateProductRequests(),
      openProductDetail: (_productId, nextReturnTo) => {
        setReturnTo(nextReturnTo as string);
        setDetail(productDetail());
        bindings.showProductScreen();
        return Promise.resolve();
      },
      refreshProductPrices: jest.fn(async () => {}),
      refreshProductWebFacts: jest.fn(async () => {}),
      saveManualProductFact: jest.fn(async () => true),
      searchGenericFood: jest.fn(async () => {}),
      selectGenericFood: jest.fn(async () => {}),
    };
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function pressHardwareBack(): boolean {
  let handled = false;
  act(() => {
    for (let index = hardwareBackHandlers.length - 1; index >= 0; index -= 1) {
      if (hardwareBackHandlers[index]?.() === true) {
        handled = true;
        break;
      }
    }
  });
  return handled;
}

test("App entry flow wires navigation through every rendered mobile screen", async () => {
  const householdState = jest.mocked(useMobileHouseholdState)();
  const substitutionPantryItem: PantryItem = {
    ...pantryItem,
    lotId: "lot-oat",
    productId: "product-oat",
    displayName: "Oat milk",
  };
  jest.mocked(useMobileHouseholdState).mockReturnValue({
    ...householdState,
    pantry: [pantryItem, substitutionPantryItem],
  });
  render(<App />);

  await waitFor(() => expect(screen.getByRole("button", { name: "Add purchase" })).toBeEnabled());
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Household" }));
  await waitFor(() => expect(screen.getByRole("header", { name: "Household" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Export household archive" }));
  await waitFor(() => expect(exportHouseholdTransferArchive).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(setActionMessage).toHaveBeenCalledWith(expect.stringContaining("SHA-256 " + "b".repeat(64))));
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "History" }));
  expect(screen.getByRole("header", { name: "History" })).toBeTruthy();
  expect(pressHardwareBack()).toBe(true);
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Statistics" }));
  expect(screen.getByRole("header", { name: "Statistics" })).toBeTruthy();
  await waitFor(() => expect(fetchHouseholdStatistics).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.getByText("Recorded statistics")).toBeTruthy());
  expect(pressHardwareBack()).toBe(true);
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("header", { name: "Cook" })).toBeTruthy());
  expect(fetchRecipes).toHaveBeenCalledTimes(1);
  expect(fetchPreparedDishes).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.getByText("Prepared 1× · 1× remaining")).toBeTruthy());
  await waitFor(() => expect(screen.getByRole("button", { name: "Preview Pantry bowl" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Add substitution for recipe ingredient 1" }));
  fireEvent.changeText(screen.getByLabelText("Recipe ingredient 1 substitution 1 amount"), "2");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  await waitFor(() => expect(saveRecipeVersion).toHaveBeenCalledWith(expect.objectContaining({
    id: "mobile:Pantry recipe",
    version: 4,
    name: "Pantry recipe",
    ingredients: [{
      id: "ingredient-1",
      kind: "product",
      productId: pantryItem.productId,
      quantity: { value: 1, unit: pantryItem.unit },
      substitutions: [{
        id: "substitution-1-1",
        productId: substitutionPantryItem.productId,
        quantity: { value: 2, unit: substitutionPantryItem.unit },
        status: "estimated",
        provenance: { kind: "recipe_author" },
      }],
    }],
  })));
  await waitFor(() => expect(previewRecipeVersion).toHaveBeenCalledWith("mobile:Pantry recipe", 4, 1));
  expect(fetchRecipes).toHaveBeenCalledTimes(2);
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  await waitFor(() => expect(screen.getAllByText("Enough stock").length).toBeGreaterThan(0));
  expect(previewRecipeVersion).toHaveBeenCalledWith("recipe-app", 1, 1);
  expect(screen.getByText("Use 1× from Whole milk")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Actual amount used for Whole milk (ingredient-1)"), "2");
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook Pantry bowl" })).toBeDisabled());
  fireEvent.press(screen.getByRole("button", { name: "Update preview with reviewed amounts" }));
  await waitFor(() => expect(previewRecipeVersion).toHaveBeenCalledWith("recipe-app", 1, 1, [{
    ingredientPath: ["ingredient-1"],
    quantity: { value: 2, unit: "piece" },
  }]));
  await waitFor(() => expect(screen.getByText("Use 2× from Whole milk")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Cook Pantry bowl" }));
  await waitFor(() => expect(cookRecipeVersion).toHaveBeenCalledWith("recipe-app", 1, {
    operationId: expect.stringMatching(/^recipe-cook-/),
    eventAt: expect.any(String),
    servings: 1,
    overrides: [{
      ingredientPath: ["ingredient-1"],
      quantity: { value: 2, unit: "piece" },
    }],
    inputs: [{
      ingredientPath: ["ingredient-1"],
      lotId: pantryItem.lotId,
      expectedRemaining: pantryItem.remaining,
      quantity: 2,
      unit: pantryItem.unit,
    }],
    output: { displayName: "Pantry bowl", quantity: 1, unit: "piece" },
  }));
  await waitFor(() => expect(fetchPreparedDishes).toHaveBeenCalledTimes(2));
  expect(refreshRemote).toHaveBeenCalledTimes(1);
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Add purchase" }));
  expect(screen.getByRole("header", { name: "Add purchase" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Resume review" }));
  await waitFor(() => expect(screen.getByRole("header", { name: "Review receipt" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Resume stocktake" }));
  expect(screen.getByRole("header", { name: "Stocktake" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: `View product details for ${pantryItem.displayName}` }));
  await waitFor(() => expect(screen.getByText(pantryItem.displayName)).toBeTruthy());
  expect(pressHardwareBack()).toBe(true);
  expect(invalidateProductRequests).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();
}, 20_000);

test("Cook carries the selected lot and pending stock, then clears focus without reloading", async () => {
  jest.mocked(unresolvedOutbox).mockResolvedValue([{
    operation_id: "pending-use", kind: "consume", state: "pending", attempts: 0,
    payload_json: "{}", payload_hash: "test", event_at: "2026-01-01T00:00:00Z",
    last_error: null, next_retry_at: null,
  }]);
  render(<App />);
  const button = await screen.findByRole("button", { name: "Cook with this lot of Whole milk" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.press(button);
  const cook = () => screen.UNSAFE_getByType(CookScreen).props;
  await waitFor(() => expect(cook().recipeSuggestions).toHaveLength(2));
  expect(cook().focusLotId).toBe(pantryItem.lotId);
  expect(cook().pantryPending).toBe(true);
  act(() => cook().onClearFocus());
  expect(cook().focusLotId).toBeUndefined();
  expect(fetchRecipes).toHaveBeenCalledTimes(1);
  expect(previewRecipeVersion).toHaveBeenCalledTimes(2);
});

test("a failed individual preview removes its obsolete advice without dropping other recipes", async () => {
  render(<App />);
  const button = await screen.findByRole("button", { name: "Cook from pantry" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.press(button);
  const preview = await screen.findByRole("button", { name: "Preview Pantry bowl" });
  await waitFor(() => expect(preview).toBeEnabled());
  fireEvent.press(preview);
  const selected = await screen.findByRole("button", { name: "Previewing Pantry bowl" });
  await waitFor(() => expect(selected).toBeEnabled());
  jest.mocked(previewRecipeVersion).mockRejectedValueOnce(new Error("offline"));
  fireEvent.press(selected);
  expect(await screen.findByText(/Preview unavailable for Pantry bowl/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Previewing Pantry bowl" })).toBeNull();
  expect(screen.UNSAFE_getByType(CookScreen).props.recipeSuggestions).toHaveLength(1);
});

test("refresh rechecks a scaled batch with its actual ingredient amounts", async () => {
  render(<App />);
  const button = await screen.findByRole("button", { name: "Cook from pantry" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.press(button);
  await waitFor(() => expect(previewRecipeVersion).toHaveBeenCalledTimes(2));
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  fireEvent.changeText(await screen.findByLabelText("Servings to cook"), "2");
  const amount = "Actual amount used for Whole milk (ingredient-1)";
  fireEvent.changeText(screen.getByLabelText(amount), "1.5");
  fireEvent.press(screen.getByRole("button", { name: "Update recipe preview" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook Pantry bowl" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Refresh dishes" }));
  await waitFor(() => expect(previewRecipeVersion).toHaveBeenCalledTimes(7));
  expect(previewRecipeVersion).toHaveBeenLastCalledWith("recipe-app", 1, 2, [{
    ingredientPath: ["ingredient-1"], quantity: { value: 1.5, unit: "piece" },
  }]);
  expect(screen.getByLabelText("Servings to cook").props.value).toBe("2");
  expect(screen.getByLabelText(amount).props.value).toBe("1.5");
});

test("leaving Cook stops scheduling previews beyond the active requests", async () => {
  const preview = jest.mocked(previewRecipeVersion);
  const original = preview.getMockImplementation()!;
  const recipes = Array.from({ length: 10 }, (_, i) => ({
    id: "dish-" + i, name: "Dish " + i, version: 1, servings: 1,
  }));
  jest.mocked(fetchRecipes).mockResolvedValueOnce(recipes);
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  preview.mockImplementation(async (...args) => { await paused; return original(...args); });
  render(<App />);
  const open = await screen.findByRole("button", { name: "Cook from pantry" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.press(open);
  await waitFor(() => expect(preview).toHaveBeenCalledTimes(4));
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  await act(async () => { release(); await paused; });
  expect(preview).toHaveBeenCalledTimes(4);
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();
});

test("a slow preview does not hold a usable recipe or replace a selection", async () => {
  const preview = jest.mocked(previewRecipeVersion);
  let reject!: (error: Error) => void;
  preview.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  render(<App />);
  const open = await screen.findByRole("button", { name: "Cook from pantry" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.press(open);
  const ready = await screen.findByRole("button", { name: "Preview Pantry bowl" });
  expect(ready).toBeEnabled();
  expect(screen.queryByText(/Preview unavailable/)).toBeNull();
  expect(screen.getByText(/Checking saved recipes/)).toBeTruthy();
  fireEvent.press(ready);
  await screen.findByRole("button", { name: "Previewing Pantry bowl" });
  await act(async () => { reject(new Error("delayed failure")); });
  expect(await screen.findByText(/Preview unavailable for Pantry recipe/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Previewing Pantry bowl" })).toBeEnabled();
  expect(preview).toHaveBeenCalledTimes(3);
});

test("Cook keeps successful suggestions and unsaved edits through failed, stale and empty refreshes", async () => {
  const preview = jest.mocked(previewRecipeVersion);
  const original = preview.getMockImplementation()!;
  preview.mockRejectedValueOnce(new Error("first unavailable"));
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  const cook = () => screen.UNSAFE_getByType(CookScreen).props;
  const refresh = () => fireEvent.press(screen.getByRole("button", { name: "Refresh dishes" }));
  await waitFor(() => expect(cook().failedRecipeIds).toEqual(["mobile:Pantry recipe"]));
  expect(cook().recipeSuggestions).toMatchObject([{ recipe: { id: "recipe-app" } }]);
  fireEvent.changeText(screen.getByLabelText("Recipe name"), "Unfinished soup");

  let release!: () => void;
  const delay = new Promise<void>((resolve) => { release = resolve; });
  preview.mockImplementationOnce(async (...args) => { await delay; return original(...args); });
  refresh();
  await waitFor(() => expect(preview).toHaveBeenCalledTimes(4));
  preview.mockImplementationOnce(original).mockRejectedValueOnce(new Error("second unavailable"));
  refresh();
  await waitFor(() => expect(cook().failedRecipeIds).toEqual(["recipe-app"]));
  await act(async () => { release(); await delay; });
  expect(cook().recipeSuggestions).toMatchObject([{ recipe: { id: "mobile:Pantry recipe" } }]);
  expect(cook().failedRecipeIds).toEqual(["recipe-app"]);

  jest.mocked(fetchRecipes).mockResolvedValueOnce([]);
  refresh();
  await waitFor(() => expect(cook().recipes).toEqual([]));
  expect(cook().recipeSuggestions).toEqual([]);
  expect(cook().failedRecipeIds).toEqual([]);
  expect(screen.getByLabelText("Recipe name").props.value).toBe("Unfinished soup");
  expect(preview).toHaveBeenCalledTimes(6);
  expect(fetchRecipes).toHaveBeenCalledTimes(4);
});

test("Cook edits an existing recipe under a new name while retaining its identity and earlier version", async () => {
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Edit recipe Pantry bowl" })).toBeTruthy());
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Edit recipe Pantry bowl" })));
  expect(fetchRecipeVersion).toHaveBeenCalledWith("recipe-app", 1);
  expect(screen.getByLabelText("Recipe name").props.value).toBe("Pantry bowl");
  fireEvent.changeText(screen.getByLabelText("Recipe name"), "Updated pantry bowl");
  fireEvent.changeText(screen.getByLabelText("Recipe servings"), "2");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  await waitFor(() => expect(saveRecipeVersion).toHaveBeenCalledWith(expect.objectContaining({
    id: "recipe-app",
    version: 2,
    name: "Updated pantry bowl",
    servings: 2,
    ingredients: [{
      id: "ingredient-1",
      kind: "product",
      productId: pantryItem.productId,
      quantity: { value: 1, unit: "piece" },
    }],
  })));
  await waitFor(() => expect(previewRecipeVersion).toHaveBeenCalledWith("recipe-app", 2, 2));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel recipe editing" })).toBeNull());
});

test("Cook persists pinned saved-recipe ingredients as nested recipe references", async () => {
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Add saved recipe ingredient" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Remove recipe ingredient 1" }));
  fireEvent.press(screen.getByRole("button", { name: "Add saved recipe ingredient" }));
  fireEvent.press(screen.getByRole("button", { name: "Use saved recipe Pantry bowl as ingredient 1" }));
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Show saved versions for ingredient 1" })));
  expect(fetchRecipeVersions).toHaveBeenCalledWith("recipe-app");
  fireEvent.press(screen.getByRole("button", { name: "Use saved recipe version 2 for ingredient 1" }));
  expect(screen.getByLabelText("Recipe ingredient 1 saved recipe version").props.value).toBe("2");
  fireEvent.changeText(screen.getByLabelText("Recipe name"), "Composite bowl");
  fireEvent.changeText(screen.getByLabelText("Recipe ingredient 1 saved recipe servings"), "2");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  await waitFor(() => expect(saveRecipeVersion).toHaveBeenCalledWith(expect.objectContaining({
    id: "mobile:Composite bowl", version: 1, name: "Composite bowl", servings: 1,
    ingredients: [{ id: "ingredient-1", kind: "recipe", recipeId: "recipe-app", recipeVersion: 2, servings: 2 }],
  })));
  await waitFor(() => expect(fetchRecipeVersionGraph).toHaveBeenCalledWith("mobile:Composite bowl", 1));
  await waitFor(() => expect(setActionMessage).toHaveBeenCalledWith(expect.stringContaining("Saved Composite bowl.")));
});

test("Cook refuses to save an edit when a newer recipe version was published", async () => {
  const errors: unknown[] = [];
  const actionFeedback = jest.mocked(useMobileActionFeedback)();
  jest.mocked(useMobileActionFeedback).mockReturnValue({
    ...actionFeedback,
    runBusy: async (work) => {
      try {
        await work();
        return true;
      } catch (reason) {
        errors.push(reason);
        return false;
      }
    },
  });
  const initialRecipes = [
    { id: "mobile:Pantry recipe", version: 3, name: "Pantry recipe", servings: 1 },
    { id: "recipe-app", version: 1, name: "Pantry bowl", servings: 1 },
  ];
  jest.mocked(fetchRecipes)
    .mockResolvedValueOnce(initialRecipes)
    .mockResolvedValueOnce([
      initialRecipes[0],
      { ...initialRecipes[1], version: 2 },
    ]);
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Edit recipe Pantry bowl" })).toBeTruthy());
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Edit recipe Pantry bowl" })));
  fireEvent.changeText(screen.getByLabelText("Recipe name"), "Outdated update");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  await waitFor(() => expect(errors).toEqual([expect.objectContaining({
    message: "This recipe has a newer version. Refresh Cook before editing again.",
  })]));
  expect(saveRecipeVersion).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Cancel recipe editing" })).toBeTruthy();
});

function paidHistoryFixture(id: string): PriceHistoryItem {
  return {
    id, purchaseLineId: `line-${id}`, productId: "product-milk",
    displayName: "Milk", rawText: id, storeName: "Market",
    observedAt: "2026-12-01T10:00:00.000Z", paidMinor: 100, currency: "EUR",
    basis: { kind: "piece", paid: { minor: 100, currency: "EUR" }, pieces: 1 },
  };
}

function useReactivePaidHistory(initial: PriceHistoryItem[]): void {
  const initialState = jest.mocked(useMobileHouseholdState)();
  jest.mocked(useMobileHouseholdState).mockImplementation(() => {
    const [prices, setPrices] = useState(initial);
    return { ...initialState, prices, setPrices };
  });
}

test("History reads explicit first-page metadata so exactly 200 observations do not imply an older page", async () => {
  const recent = Array.from({ length: 200 }, (_, index) => paidHistoryFixture(`price-${index}`));
  useReactivePaidHistory(recent);
  jest.mocked(fetchPriceHistoryPage).mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValue({ prices: recent });
  render(<App />);

  await waitFor(() => expect(screen.getByRole("button", { name: "History" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "History" }));
  await waitFor(() => expect(screen.getByText(/Could not refresh paid price history: Offline/)).toBeTruthy());
  expect(screen.queryByRole("button", { name: "Load older paid prices" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Retry paid price history" }));
  await waitFor(() => expect(fetchPriceHistoryPage).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Retry paid price history" })).toBeNull());
  expect(screen.getByText(/200 of 200 loaded paid prices shown/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Load older paid prices" })).toBeNull();
});

test("History loads older purchases with retry, deduplication and a fresh page on reopening", async () => {
  const recent = Array.from({ length: 50 }, (_, index) => ({
    id: `purchase-${String(index).padStart(3, "0")}`,
    receiptDraftId: `draft-${index}`, storeName: "Market",
    purchasedAt: "2026-12-01T10:00:00Z", printedTotalMinor: 249, lineCount: 1,
  }));
  const older = { ...recent[0]!, id: "purchase-older", receiptDraftId: "draft-older" };
  jest.mocked(fetchPurchaseHistoryPage)
    .mockResolvedValueOnce({ purchases: recent, nextBeforePurchaseId: recent[49]!.id })
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce({ purchases: [recent[49]!, older, older] })
    .mockResolvedValueOnce({ purchases: recent });
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "History" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "History" }));
  await waitFor(() => expect(screen.getByText("50 household purchases currently loaded.")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Load older purchases" }));
  await waitFor(() => expect(screen.getByText("Could not load older purchases: Offline")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Load older purchases" }));
  await waitFor(() => expect(screen.getByText("51 household purchases currently loaded.")).toBeTruthy());
  expect(screen.queryByRole("button", { name: "Load older purchases" })).toBeNull();
  expect(fetchPurchaseHistoryPage).toHaveBeenNthCalledWith(2, recent[49]!.id);
  expect(fetchPurchaseHistoryPage).toHaveBeenNthCalledWith(3, recent[49]!.id);
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  fireEvent.press(screen.getByRole("button", { name: "History" }));
  await waitFor(() => expect(fetchPurchaseHistoryPage).toHaveBeenCalledTimes(4));
  await waitFor(() => expect(screen.getByText("50 household purchases currently loaded.")).toBeTruthy());
});

test("a household snapshot refresh cancels outstanding older-purchase responses", async () => {
  const recent = [{ id: "purchase-new", receiptDraftId: "draft-new", storeName: "Market",
    purchasedAt: "2026-12-01T10:00:00Z", printedTotalMinor: 249, lineCount: 1 }];
  const originalRuntime = jest.mocked(createMobileHouseholdRuntime).getMockImplementation()!;
  let replaceSnapshotPurchases: ((purchases: typeof recent) => void) | undefined;
  jest.mocked(createMobileHouseholdRuntime).mockImplementation((db, access, state) => {
    replaceSnapshotPurchases = state.setPurchases;
    return originalRuntime(db, access, state);
  });
  let resolveOlder!: (page: { purchases: typeof recent }) => void;
  jest.mocked(fetchPurchaseHistoryPage).mockImplementation((before) => before
    ? new Promise((resolve) => { resolveOlder = resolve; })
    : Promise.resolve({ purchases: recent, nextBeforePurchaseId: recent[0]!.id }));
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "History" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "History" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Load older purchases" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Load older purchases" }));
  await waitFor(() => expect(fetchPurchaseHistoryPage).toHaveBeenCalledTimes(2));
  act(() => replaceSnapshotPurchases?.(recent));
  await waitFor(() => expect(fetchPurchaseHistoryPage).toHaveBeenCalledTimes(3));
  await act(async () => { resolveOlder({ purchases: [{ ...recent[0]!, id: "stale-purchase" }] }); });
  expect(screen.getByText("1 household purchase currently loaded.")).toBeTruthy();
});

test("History retries older pages, deduplicates results and reinitializes when reopened", async () => {
  const recent = Array.from({ length: 200 }, (_, index) => paidHistoryFixture(`price-${index}`));
  const older = [paidHistoryFixture("only-older-1"), paidHistoryFixture("only-older-2")];
  useReactivePaidHistory(recent);
  jest.mocked(fetchPriceHistoryPage).mockResolvedValue({ prices: recent, nextBeforePriceId: recent[199]!.id });
  jest.mocked(fetchOlderPrices).mockRejectedValueOnce(new Error("Temporary failure"))
    .mockResolvedValueOnce({ prices: [recent[199]!, older[0]!, older[0]!, older[1]!, older[1]!] });
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "History" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "History" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Load older paid prices" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Load older paid prices" }));
  await waitFor(() => expect(screen.getByText(/Could not load older paid prices: Temporary failure/)).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Load older paid prices" }));
  await waitFor(() => expect(screen.getByText(/202 of 202 loaded paid prices shown/)).toBeTruthy());
  expect(screen.queryByRole("button", { name: "Load older paid prices" })).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  fireEvent.press(screen.getByRole("button", { name: "History" }));
  await waitFor(() => expect(fetchPriceHistoryPage).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByText(/200 of 200 loaded paid prices shown/)).toBeTruthy());
  expect(screen.getByRole("button", { name: "Load older paid prices" })).toBeTruthy();
});

test("a household snapshot refresh cancels the outstanding older-price request", async () => {
  const recent = Array.from({ length: 200 }, (_, index) => paidHistoryFixture(`price-${index}`));
  useReactivePaidHistory(recent);
  const originalRuntime = jest.mocked(createMobileHouseholdRuntime).getMockImplementation()!;
  let replaceSnapshotPrices: ((prices: PriceHistoryItem[]) => void) | undefined;
  jest.mocked(createMobileHouseholdRuntime).mockImplementation((db, access, state) => {
    replaceSnapshotPrices = state.setPrices;
    return originalRuntime(db, access, state);
  });
  let resolveOlder!: (page: { prices: PriceHistoryItem[] }) => void;
  jest.mocked(fetchOlderPrices).mockImplementation(() => new Promise((resolve) => { resolveOlder = resolve; }));
  jest.mocked(fetchPriceHistoryPage).mockResolvedValue({ prices: recent, nextBeforePriceId: recent[199]!.id });
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "History" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "History" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Load older paid prices" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Load older paid prices" }));
  await waitFor(() => expect(fetchOlderPrices).toHaveBeenCalledTimes(1));
  act(() => replaceSnapshotPrices?.(recent));
  await waitFor(() => expect(fetchPriceHistoryPage).toHaveBeenCalledTimes(2));
  await act(async () => { resolveOlder({ prices: [paidHistoryFixture("stale-price")] }); });
  expect(screen.queryByText(/201 of 201 loaded paid prices shown/)).toBeNull();
  expect(screen.getByText(/200 of 200 loaded paid prices shown/)).toBeTruthy();
});

test("Cook loads completed dish history in server pages while retaining active dishes", async () => {
  const completed = Array.from({ length: 6 }, (_, index): PreparedDishSummary => ({
    ...preparedDish,
    preparationId: `completed-${index + 1}`,
    outputProductName: `Historical soup ${index + 1}`,
    remaining: 0,
    eaten: 1,
    active: false,
    explicitlyClosed: false,
  }));
  jest.mocked(fetchCompletedPreparedDishPage)
    .mockResolvedValueOnce({ preparations: completed.slice(0, 5), nextCursor: "cursor/one" })
    .mockResolvedValueOnce({ preparations: [completed[5]!], nextCursor: null });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText("Historical soup 5")).toBeTruthy());
  expect(fetchPreparedDishes).toHaveBeenCalledWith("active");
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(1, 5);
  expect(screen.getByRole("button", { name: "Ate all of Pantry bowl" })).toBeEnabled();
  expect(screen.queryByText("Historical soup 6")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Show more completed dishes" }));
  await waitFor(() => expect(screen.getByText("Historical soup 6")).toBeTruthy());
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(2, 5, "cursor/one");
  expect(screen.queryByRole("button", { name: "Show more completed dishes" })).toBeNull();
});

test("Cook keeps active dishes usable while a failed completed page can be retried", async () => {
  const completed = {
    ...preparedDish,
    preparationId: "completed-retry",
    outputProductName: "Recovered soup",
    remaining: 0,
    active: false,
  };
  jest.mocked(fetchCompletedPreparedDishPage)
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce({ preparations: [completed], nextCursor: null });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText(/Could not load completed dishes.*Offline/)).toBeTruthy());
  expect(screen.getByRole("button", { name: "Ate all of Pantry bowl" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: "Retry completed dishes" }));
  await waitFor(() => expect(screen.getByText("Recovered soup")).toBeTruthy());
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(2, 5, undefined);
  expect(screen.queryByText(/Could not load completed dishes/)).toBeNull();
});

test("Cook retries a later completed page without losing already loaded dishes", async () => {
  const completed = Array.from({ length: 6 }, (_, index): PreparedDishSummary => ({
    ...preparedDish,
    preparationId: `page-retry-${index}`,
    outputProductName: `Page retry soup ${index}`,
    remaining: 0,
    active: false,
  }));
  jest.mocked(fetchCompletedPreparedDishPage)
    .mockResolvedValueOnce({ preparations: completed.slice(0, 5), nextCursor: "cursor/retry" })
    .mockRejectedValueOnce(new Error("Offline on page two"))
    .mockResolvedValueOnce({ preparations: [completed[5]!], nextCursor: null });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText("Page retry soup 4")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Show more completed dishes" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry completed dishes" })).toBeEnabled());
  expect(screen.getByText("Page retry soup 0")).toBeTruthy();
  expect(screen.queryByText("Page retry soup 5")).toBeNull();
  expect(screen.getByRole("button", { name: "Ate all of Pantry bowl" })).toBeEnabled();

  fireEvent.press(screen.getByRole("button", { name: "Retry completed dishes" }));
  await waitFor(() => expect(screen.getByText("Page retry soup 5")).toBeTruthy());
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(2, 5, "cursor/retry");
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(3, 5, "cursor/retry");
  expect(screen.queryByRole("button", { name: "Show more completed dishes" })).toBeNull();
});

test("Cook refreshes the latest dish pages and ignores an older pending page", async () => {
  const oldDishes = Array.from({ length: 5 }, (_, index): PreparedDishSummary => ({
    ...preparedDish,
    preparationId: `refresh-old-${index}`,
    outputProductName: `Old stew ${index}`,
    active: false,
    remaining: 0,
  }));
  const refreshedDish: PreparedDishSummary = {
    ...preparedDish,
    preparationId: "refresh-new",
    outputProductName: "Fresh stew",
    active: false,
    remaining: 0,
  };
  let resolveStale!: (page: { preparations: PreparedDishSummary[]; nextCursor: string | null }) => void;
  const stalePage = new Promise<{ preparations: PreparedDishSummary[]; nextCursor: string | null }>(
    (resolve) => { resolveStale = resolve; },
  );
  jest.mocked(fetchCompletedPreparedDishPage)
    .mockResolvedValueOnce({ preparations: oldDishes, nextCursor: "stale-cursor" })
    .mockReturnValueOnce(stalePage)
    .mockResolvedValueOnce({ preparations: [refreshedDish], nextCursor: null });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText("Old stew 4")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Previewing Pantry bowl" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Show more completed dishes" }));
  await waitFor(() => expect(fetchCompletedPreparedDishPage).toHaveBeenCalledTimes(2));

  fireEvent.press(screen.getByRole("button", { name: "Refresh dishes" }));
  await waitFor(() => expect(screen.getByText("Fresh stew")).toBeTruthy());
  expect(screen.queryByText("Old stew 0")).toBeNull();
  expect(screen.getByRole("button", { name: "Ate all of Pantry bowl" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Previewing Pantry bowl" })).toBeTruthy();

  resolveStale({ preparations: [oldDishes[0]!], nextCursor: null });
  await waitFor(() => expect(screen.queryByText("Old stew 0")).toBeNull());
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(3, 5);
});

test("Cook searches completed dishes, retries matching pages, and clears without changing active dishes or recipe preview", async () => {
  const found = Array.from({ length: 6 }, (_, index): PreparedDishSummary => ({
    ...preparedDish,
    preparationId: `search-soup-${index}`,
    outputProductName: `Found soup ${index}`,
    active: false,
    remaining: 0,
  }));
  jest.mocked(fetchCompletedPreparedDishPage)
    .mockResolvedValueOnce({ preparations: [], nextCursor: null })
    .mockResolvedValueOnce({ preparations: found.slice(0, 5), nextCursor: "soup/cursor" })
    .mockRejectedValueOnce(new Error("Offline search page"))
    .mockResolvedValueOnce({ preparations: [found[5]!], nextCursor: null })
    .mockResolvedValueOnce({ preparations: [], nextCursor: null });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText("No completed dishes yet.")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Previewing Pantry bowl" })).toBeTruthy());

  fireEvent.changeText(screen.getByLabelText("Search completed dishes"), "  soup  ");
  fireEvent.press(screen.getByRole("button", { name: "Search dishes" }));
  await waitFor(() => expect(screen.getByText("Found soup 4")).toBeTruthy());
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(2, 5, undefined, "soup");
  expect(screen.getByText("Showing matches for soup")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Ate all of Pantry bowl" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Previewing Pantry bowl" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Show more completed dishes" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry completed dishes" })).toBeEnabled());
  expect(screen.queryByText("Found soup 5")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Retry completed dishes" }));
  await waitFor(() => expect(screen.getByText("Found soup 5")).toBeTruthy());
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(3, 5, "soup/cursor", "soup");
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(4, 5, "soup/cursor", "soup");

  fireEvent.press(screen.getByRole("button", { name: "Clear search" }));
  await waitFor(() => expect(screen.getByText("No completed dishes yet.")).toBeTruthy());
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(5, 5);
  expect(screen.queryByText("Found soup 0")).toBeNull();
  expect(screen.getByRole("button", { name: "Previewing Pantry bowl" })).toBeTruthy();
}, 20_000);

test("Cook ignores pending results from an older completed-dish search", async () => {
  const soup: PreparedDishSummary = { ...preparedDish, preparationId: "old-soup", outputProductName: "Old soup", active: false, remaining: 0 };
  const pasta: PreparedDishSummary = { ...preparedDish, preparationId: "new-pasta", outputProductName: "New pasta", active: false, remaining: 0 };
  let resolveSoup!: (page: { preparations: PreparedDishSummary[]; nextCursor: string | null }) => void;
  const pendingSoup = new Promise<{ preparations: PreparedDishSummary[]; nextCursor: string | null }>(
    (resolve) => { resolveSoup = resolve; },
  );
  jest.mocked(fetchCompletedPreparedDishPage)
    .mockResolvedValueOnce({ preparations: [], nextCursor: null })
    .mockReturnValueOnce(pendingSoup)
    .mockResolvedValueOnce({ preparations: [pasta], nextCursor: null });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText("No completed dishes yet.")).toBeTruthy());
  fireEvent.changeText(screen.getByLabelText("Search completed dishes"), "soup");
  fireEvent.press(screen.getByRole("button", { name: "Search dishes" }));
  await waitFor(() => expect(fetchCompletedPreparedDishPage).toHaveBeenCalledTimes(2));
  fireEvent.changeText(screen.getByLabelText("Search completed dishes"), "pasta");
  fireEvent.press(screen.getByRole("button", { name: "Search dishes" }));
  await waitFor(() => expect(screen.getByText("New pasta")).toBeTruthy());
  resolveSoup({ preparations: [soup], nextCursor: "stale-cursor" });
  await waitFor(() => expect(screen.queryByText("Old soup")).toBeNull());
  expect(screen.getByText("Showing matches for pasta")).toBeTruthy();
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(3, 5, undefined, "pasta");
  expect(screen.getByRole("button", { name: "Ate all of Pantry bowl" })).toBeEnabled();
});

test("Cook refreshes the current search after a reconciled preparation command", async () => {
  const originalRuntime = jest.mocked(createMobileHouseholdRuntime).getMockImplementation()!;
  let reconcile: ((dishes: PreparedDishSummary[], operationId: string) => void) | undefined;
  jest.mocked(createMobileHouseholdRuntime).mockImplementation((...args) => {
    reconcile = args[2].reconcilePreparedDishes;
    return originalRuntime(...args);
  });
  const matchingDish: PreparedDishSummary = { ...preparedDish, preparationId: "before-meal-soup", outputProductName: "Before meal soup", active: false, remaining: 0 };
  const updatedDish: PreparedDishSummary = { ...preparedDish, preparationId: "after-meal-soup", outputProductName: "After meal soup", active: false, remaining: 0 };
  jest.mocked(fetchCompletedPreparedDishPage)
    .mockResolvedValueOnce({ preparations: [], nextCursor: null })
    .mockResolvedValueOnce({ preparations: [matchingDish], nextCursor: null })
    .mockResolvedValueOnce({ preparations: [updatedDish], nextCursor: null });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText("No completed dishes yet.")).toBeTruthy());
  fireEvent.changeText(screen.getByLabelText("Search completed dishes"), "soup");
  fireEvent.press(screen.getByRole("button", { name: "Search dishes" }));
  await waitFor(() => expect(screen.getByText("Before meal soup")).toBeTruthy());

  act(() => reconcile?.([preparedDish, matchingDish], "reconciled-meal"));
  await waitFor(() => expect(screen.getByText("After meal soup")).toBeTruthy());
  expect(fetchCompletedPreparedDishPage).toHaveBeenNthCalledWith(3, 5, undefined, "soup");
  expect(screen.queryByText("Before meal soup")).toBeNull();
  expect(screen.getByRole("button", { name: "Ate all of Pantry bowl" })).toBeEnabled();
});

test("recipe shopping retry reuses one operation through reconciliation failure", async () => {
  const shoppingIntent: ShoppingIntent = {
    id: "intent-recipe-milk",
    productId: pantryItem.productId,
    productName: pantryItem.displayName,
    sourceMovementId: null,
    origin: {
      kind: "recipe",
      recipeId: "recipe-app",
      recipeVersion: 1,
      ingredientPath: ["ingredient-1"],
    },
    quantity: { value: 1, unit: "piece" },
    unit: "piece",
    quantityStatus: "exact",
    state: "active",
    resolution: null,
    createdByMemberId: "member:legacy",
    resolvedByMemberId: null,
    createdAt: "2026-12-01T18:00:00.000Z",
    updatedAt: "2026-12-01T18:00:00.000Z",
    resolvedAt: null,
  };
  jest.mocked(previewRecipeVersion).mockImplementation(async (recipeId, version, servings, overrides) => ({
    recipe: {
      id: recipeId,
      version,
      name: recipeId === "recipe-app" ? "Pantry bowl" : "Pantry recipe",
    },
    servings,
    availability: {
      status: "exact",
      issues: [],
      demands: [{
        ingredientPath: ["ingredient-1"],
        productId: pantryItem.productId,
        required: overrides?.find((override) => override.ingredientPath.join("/") === "ingredient-1")?.quantity
          ?? { value: servings, unit: "piece" },
        available: { value: 0, unit: "piece" },
        missing: { value: servings, unit: "piece" },
        status: "exact",
        candidateLots: [],
        conversionGapLotIds: [],
      }],
    },
  }));
  jest.mocked(createRecipeShoppingIntents).mockResolvedValue([shoppingIntent]);
  jest.mocked(fetchShoppingIntents).mockReset();
  jest.mocked(fetchShoppingIntents)
    .mockRejectedValueOnce(new Error("shopping reconciliation unavailable"))
    .mockResolvedValue([shoppingIntent]);
  jest.mocked(useMobileActionFeedback).mockReturnValue({
    busy: false,
    message: null,
    error: null,
    setMessage: setActionMessage,
    setError: jest.fn(),
    runBusy: async (work) => {
      try {
        await work();
        return true;
      } catch {
        return false;
      }
    },
    reportError: jest.fn(),
  });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Preview Pantry bowl" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  const addButton = await screen.findByRole("button", { name: "Add missing to Shopping" });
  expect(addButton).toBeEnabled();

  fireEvent.changeText(screen.getByLabelText("Servings to cook"), "2");
  fireEvent.changeText(screen.getByLabelText("Actual amount used for Whole milk (ingredient-1)"), "2");
  expect(addButton).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Update recipe preview" }));
  await waitFor(() => expect(previewRecipeVersion).toHaveBeenCalledWith("recipe-app", 1, 2, [{
    ingredientPath: ["ingredient-1"],
    quantity: { value: 2, unit: "piece" },
  }]));
  await waitFor(() => expect(screen.getByRole("button", { name: "Add missing to Shopping" })).toBeEnabled());

  fireEvent.press(screen.getByRole("button", { name: "Add missing to Shopping" }));
  await waitFor(() => expect(createRecipeShoppingIntents).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(fetchShoppingIntents).toHaveBeenCalledTimes(1));
  expect(setActionMessage).not.toHaveBeenCalledWith("Added missing ingredients from Pantry bowl to Shopping.");
  await waitFor(() => expect(screen.getByRole("button", { name: "Add missing to Shopping" })).toBeDisabled());

  fireEvent.changeText(screen.getByLabelText("Servings to cook"), "3");
  expect(screen.getByRole("button", { name: "Add missing to Shopping" })).toBeDisabled();

  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  fireEvent.press(screen.getByRole("button", { name: "Shopping" }));
  await screen.findByText("A shopping change is queued. Retry it here, or review its details in Kitchen.");
  expect(createRecipeShoppingIntents).toHaveBeenCalledTimes(1);
  expect(refreshMinimumStockSuggestions).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Retry queued changes · 1" }));
  await waitFor(() => expect(createRecipeShoppingIntents).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(fetchShoppingIntents).toHaveBeenCalledTimes(2));
  const firstRequest = jest.mocked(createRecipeShoppingIntents).mock.calls[0]?.[2];
  const secondRequest = jest.mocked(createRecipeShoppingIntents).mock.calls[1]?.[2];
  expect(firstRequest).toEqual({
    operationId: expect.stringMatching(/^recipe-shopping-/),
    eventAt: expect.any(String),
    servings: 2,
    overrides: [{
      ingredientPath: ["ingredient-1"],
      quantity: { value: 2, unit: "piece" },
    }],
  });
  expect(secondRequest).toEqual(firstRequest);
  expect(setActionMessage).not.toHaveBeenCalledWith("Added missing ingredients from Pantry bowl to Shopping.");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Retry queued changes · 1" })).toBeNull());
  await waitFor(() => expect(screen.getByRole("header", { name: "Shopping" })).toBeTruthy());
  await waitFor(() => expect(screen.getAllByText(pantryItem.displayName).length).toBeGreaterThan(0));
});

test("Shopping stays unavailable when initial refresh cannot be queued and recovers on retry", async () => {
  jest.mocked(enqueueOperation).mockRejectedValueOnce(new Error("Local write unavailable"));
  const feedback = jest.mocked(useMobileActionFeedback)();
  jest.mocked(useMobileActionFeedback).mockReturnValue({
    ...feedback,
    runBusy: async (work) => {
      try {
        await work();
        return true;
      } catch {
        return false;
      }
    },
  });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Shopping" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Shopping" }));
  await waitFor(() => expect(enqueueOperation).toHaveBeenCalledTimes(1));
  await screen.findByText("Current shopping list is unavailable.");
  expect(screen.queryByText("The household shopping list is empty.")).toBeNull();
  expect(refreshMinimumStockSuggestions).not.toHaveBeenCalled();
  expect(fetchShoppingIntents).not.toHaveBeenCalled();

  fireEvent.press(screen.getByRole("button", { name: "Refresh shopping list" }));
  await screen.findByText("The household shopping list is empty.");
  expect(refreshMinimumStockSuggestions).toHaveBeenCalledTimes(1);
  expect(fetchShoppingIntents).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Current shopping list is unavailable.")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(screen.queryByRole("button", { name: "Retry queued changes · 1" })).toBeNull();
});

test("Shopping exposes a committed rule refresh conflict and reopens from authoritative state after discard", async () => {
  const rule = {
    productId: pantryItem.productId,
    productName: pantryItem.displayName,
    minimum: { value: 4, unit: "piece" as const },
    target: null,
    createdByMemberId: "member:legacy",
    updatedByMemberId: "member:legacy",
    createdAt: "2026-12-03T12:00:00.000Z",
    updatedAt: "2026-12-03T12:00:00.000Z",
  };
  jest.mocked(saveMinimumStockRule).mockResolvedValueOnce(rule);
  jest.mocked(fetchMinimumStockRules).mockResolvedValueOnce([]).mockResolvedValueOnce([rule]);
  jest.mocked(refreshMinimumStockSuggestions)
    .mockResolvedValueOnce({ intents: [], resolvedIntentIds: [] })
    .mockRejectedValueOnce(new ApiRequestError("Conflicting refresh identity", 409));

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Shopping" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Shopping" }));
  const minimum = await screen.findByLabelText(`Minimum stock for ${pantryItem.displayName}`);
  fireEvent.changeText(minimum, "4");
  fireEvent.press(screen.getByRole("button", { name: "Save minimum" }));
  await screen.findByText("Resolve the queued shopping change in Kitchen before submitting another.");
  expect(saveMinimumStockRule).toHaveBeenCalledTimes(1);
  const request = jest.mocked(saveMinimumStockRule).mock.calls[0]![1];
  expect(refreshMinimumStockSuggestions).toHaveBeenCalledTimes(2);
  expect(refreshMinimumStockSuggestions).toHaveBeenLastCalledWith({
    operationId: `${request.operationId}:refresh`, eventAt: request.eventAt,
  });
  expect(fetchMinimumStockRules).toHaveBeenCalledTimes(1);

  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  await screen.findByText(/Rule change saved on server; derived refresh conflicted/);
  fireEvent.press(screen.getByRole("button", { name: "Discard failed change and continue" }));
  fireEvent.press(screen.getByRole("button", { name: "Shopping" }));
  await screen.findByRole("button", { name: "Update minimum" });
  expect(screen.getByLabelText(`Minimum stock for ${pantryItem.displayName}`).props.value).toBe("4");
  expect(saveMinimumStockRule).toHaveBeenCalledTimes(1);
  expect(refreshMinimumStockSuggestions).toHaveBeenCalledTimes(3);
  expect(jest.mocked(refreshMinimumStockSuggestions).mock.calls[2]![0].operationId).not.toBe(`${request.operationId}:refresh`);
  expect(fetchMinimumStockRules).toHaveBeenCalledTimes(2);
});

test("Shopping recovers a rejected duplicate addition without resending it or losing the existing item", async () => {
  const duplicateMessage = "This product is already on the Shopping list. Refresh Shopping to review it.";
  const existing: ShoppingIntent = {
    id: "housemate-intent-milk",
    productId: pantryItem.productId,
    productName: pantryItem.displayName,
    sourceMovementId: null,
    origin: { kind: "explicit_user" },
    quantity: { value: 3, unit: "piece" },
    unit: "piece",
    quantityStatus: "exact",
    state: "active",
    resolution: null,
    createdByMemberId: "member:housemate",
    resolvedByMemberId: null,
    createdAt: "2026-12-11T12:00:00.000Z",
    updatedAt: "2026-12-11T12:00:00.000Z",
    resolvedAt: null,
  };
  jest.mocked(useMobileHouseholdState)().products = [
    { id: pantryItem.productId, kind: "packaged", displayName: pantryItem.displayName },
  ];
  jest.mocked(createShoppingIntent).mockRejectedValueOnce(new ApiRequestError(duplicateMessage, 409));
  jest.mocked(fetchShoppingIntents).mockResolvedValueOnce([]).mockResolvedValue([existing]);

  const view = render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Shopping" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Shopping" }));
  await screen.findByText("The household shopping list is empty.");
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), pantryItem.displayName);
  fireEvent.press(screen.getByRole("button", { name: `Add ${pantryItem.displayName}` }));

  await screen.findByRole("button", { name: "Keep existing item and continue" });
  expect(createShoppingIntent).toHaveBeenCalledTimes(1);
  expect(setActionMessage).not.toHaveBeenCalledWith("Added to shopping list");
  expect(setActionMessage).toHaveBeenCalledWith(expect.stringContaining("already on the household Shopping list"));

  // Reopening reconstructs the conflict notice from the durable failed row.
  view.unmount();
  render(<App />);
  fireEvent.press(await screen.findByRole("button", { name: "Shopping" }));
  await screen.findByRole("button", { name: "Keep existing item and continue" });
  expect(createShoppingIntent).toHaveBeenCalledTimes(1);

  fireEvent.press(screen.getByRole("button", { name: "Keep existing item and continue" }));
  await waitFor(() => expect(fetchShoppingIntents).toHaveBeenCalledTimes(2));
  await screen.findByText("Source · Household addition");
  expect(screen.getByText("Added by another household member")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), pantryItem.displayName);
  expect(screen.getByRole("button", { name: `${pantryItem.displayName} already on shopping list` })).toBeDisabled();
  expect(createShoppingIntent).toHaveBeenCalledTimes(1);
  expect(setActionMessage).not.toHaveBeenCalledWith("Added to shopping list");
});

test("Shopping imports a named external candidate by exact barcode through its durable create command", async () => {
  const barcode = "8711327624511";
  const product = { id: `gtin:${barcode}`, kind: "packaged" as const, displayName: "Green ice tea strawberry", barcode };
  const search = jest.spyOn(productsApi, "searchOpenFoodFactsProducts").mockResolvedValue({
    products: [{ barcode, displayName: product.displayName, brand: "Lipton" }],
    cacheHit: false,
  });
  const importProduct = jest.spyOn(productsApi, "importOpenFoodFactsProduct").mockResolvedValue({
    barcode, product, cacheHit: false,
  });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Shopping" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Shopping" }));
  await screen.findByText("The household shopping list is empty.");
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "Lipton strawberry");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts by name" }));
  await screen.findByText(product.displayName);
  expect(search).toHaveBeenCalledWith("Lipton strawberry");
  fireEvent.press(screen.getByRole("button", { name: `Import and add ${product.displayName} (${barcode})` }));

  await waitFor(() => expect(importProduct).toHaveBeenCalledWith(barcode));
  await waitFor(() => expect(createShoppingIntent).toHaveBeenCalledWith(expect.objectContaining({ productId: product.id })));
  expect(enqueueOperation).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ kind: "shopping_command" }));
  expect(refreshRemote).toHaveBeenCalled();
  await waitFor(() => expect(setActionMessage).toHaveBeenCalledWith("Added to shopping list"));
});

test("Shopping accepts a concurrent replay completion only for the submitted command", async () => {
  const createRuntime = jest.mocked(createMobileHouseholdRuntime).getMockImplementation()!;
  jest.mocked(createMobileHouseholdRuntime).mockImplementation((...args) => {
    const runtime = createRuntime(...args);
    const replay = runtime.replayThroughOperation;
    return {
      ...runtime,
      replayThroughOperation: async (id) => {
        // Another replay owns the completed operation before the caller observes its result.
        await replay(id);
        return null;
      },
    };
  });
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Shopping" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Shopping" }));
  await screen.findByText("The household shopping list is empty.");
  fireEvent.press(screen.getByRole("button", { name: "Refresh shopping" }));
  await waitFor(() => expect(setActionMessage).toHaveBeenCalledWith("Shopping list refreshed"));
  expect(refreshMinimumStockSuggestions).toHaveBeenCalledTimes(2);
  expect(fetchShoppingIntents).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Current shopping list is unavailable.")).toBeNull();
  expect(setActionMessage).not.toHaveBeenCalledWith(expect.stringContaining("no longer present"));
});

test("Shopping does not treat an unexplained missing command as a successful refresh", async () => {
  const createRuntime = jest.mocked(createMobileHouseholdRuntime).getMockImplementation()!;
  jest.mocked(createMobileHouseholdRuntime).mockImplementation((...args) => {
    const runtime = createRuntime(...args);
    return { ...runtime, replayThroughOperation: async () => null };
  });
  jest.mocked(outboxOperation).mockResolvedValueOnce(null);
  // Model an operation that disappeared without the matching reconciliation callback.
  jest.mocked(unresolvedOutbox).mockResolvedValue([]);
  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Shopping" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Shopping" }));
  await waitFor(() => expect(setActionMessage).toHaveBeenCalledWith(expect.stringContaining("no longer present")));
  expect(screen.getByText("Current shopping list is unavailable.")).toBeTruthy();
  expect(screen.queryByText("The household shopping list is empty.")).toBeNull();
  expect(refreshMinimumStockSuggestions).not.toHaveBeenCalled();
});

test("joining shows the household and member before activating a session", async () => {
  const previous = process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
  process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = "true";
  const preview = { token: "secret-claim", householdName: "Shared home", memberName: "Alex" };
  jest.mocked(loadMobileSession).mockResolvedValue(null);
  jest.mocked(previewInvitation).mockResolvedValue(preview);
  jest.mocked(joinHousehold).mockResolvedValue({ token: preview.token, householdId: "home", memberId: "alex" });
  try {
    render(<App />);
    for (const action of ["Cancel", "Join household"]) {
      fireEvent.changeText(await screen.findByLabelText("Household session token"), "invite_example");
      fireEvent.press(screen.getByLabelText("Review invitation"));
      expect(await screen.findByText("Join Shared home as Alex?")).toBeTruthy();
      expect(screen.queryByText(preview.token)).toBeNull();
      expect(joinHousehold).not.toHaveBeenCalled();
      expect(createMobileHouseholdLifecycle).not.toHaveBeenCalled();
      fireEvent.press(screen.getByLabelText(action));
    }
    expect(await screen.findByText("Kitchen")).toBeTruthy();
    expect(joinHousehold).toHaveBeenCalledTimes(1);
    expect(joinHousehold).toHaveBeenCalledWith(preview);
  } finally {
    if (previous === undefined) delete process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
    else process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = previous;
  }
});

test("cancelling after a lost join response warns when server cancellation is unconfirmed", async () => {
  const prior = process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
  process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = "true";
  const preview = { token: "pending-claim", householdName: "Shared home", memberName: "Alex" };
  jest.mocked(loadMobileSession).mockResolvedValueOnce(null);
  jest.mocked(previewInvitation).mockResolvedValueOnce(preview);
  jest.mocked(joinHousehold).mockRejectedValueOnce(new Error("Lost response"));
  jest.mocked(forgetPendingJoin).mockResolvedValueOnce("unconfirmed");
  try {
    render(<App />);
    fireEvent.changeText(await screen.findByLabelText("Household session token"), "invite_example");
    fireEvent.press(screen.getByLabelText("Review invitation"));
    fireEvent.press(await screen.findByLabelText("Join household"));
    expect(await screen.findByText("Lost response")).toBeTruthy();
    expect(screen.getByText(/Cancel asks the server/)).toBeTruthy();
    fireEvent.press(screen.getByLabelText("Cancel"));
    expect(await screen.findByText(/server may still have an active session/)).toBeTruthy();
    expect(forgetPendingJoin).toHaveBeenCalledWith(preview);
    expect(screen.getByLabelText("Household session token")).toHaveProp("value", "");
    expect(createMobileHouseholdLifecycle).not.toHaveBeenCalled();
  } finally {
    if (prior === undefined) delete process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
    else process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = prior;
  }
});

test("voluntary departure rechecks the durable queue before clearing the signed-in household", async () => {
  const prior = process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
  process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = "true";
  const session = { token: "member-token", householdId: "home", memberId: "member:sam" };
  jest.mocked(loadMobileSession).mockResolvedValue(session);
  jest.mocked(fetchHouseholdMembers).mockResolvedValue([{ memberId: session.memberId, displayName: "Sam", canLeave: true }]);
  jest.mocked(useMobileReceiptState).mockReturnValue({ ...jest.mocked(useMobileReceiptState)(), session: null, draft: null });
  jest.mocked(unresolvedOutbox).mockResolvedValue([{
    operation_id: "pending-use", kind: "consume", state: "pending", attempts: 0,
    payload_json: "{}", payload_hash: "test", event_at: "2026-01-01T00:00:00Z",
    last_error: null, next_retry_at: null,
  }]);
  try {
    render(<App />);
    fireEvent.press(await screen.findByRole("button", { name: "Household" }));
    fireEvent.press(await screen.findByLabelText("Show members"));
    async function expectBlocked() {
      fireEvent.press(await screen.findByLabelText("Leave household"));
      fireEvent.press(screen.getByLabelText("Confirm leaving"));
      expect(await screen.findByText(/resolve queued changes/)).toBeTruthy();
      expect(endHouseholdMembership).not.toHaveBeenCalled();
      expect(clearMobileSession).not.toHaveBeenCalled();
    }
    await expectBlocked();
    jest.mocked(unresolvedOutbox).mockResolvedValue([]);
    // Persisted work may not yet be reflected in the rendered screen.
    jest.mocked(activeReceiptSession).mockResolvedValueOnce(receiptSession);
    await expectBlocked();
    const attempt = { fileUri: "file:///documents/archive.json", sizeBytes: 512, sha256: "a".repeat(64), sessionId: null };
    jest.mocked(readHouseholdTransferImportAttempt).mockResolvedValueOnce(attempt);
    await expectBlocked();
    jest.mocked(readHouseholdTransferExportAttempt).mockResolvedValueOnce(attempt);
    await expectBlocked();
    const access = { householdId: session.householdId, memberId: session.memberId };
    expect(activeReceiptSession).toHaveBeenCalledWith(expect.anything(), access);
    expect(readHouseholdTransferImportAttempt).toHaveBeenLastCalledWith(expect.anything(), access);
    fireEvent.press(screen.getByLabelText("Leave household"));
    fireEvent.press(screen.getByLabelText("Confirm leaving"));
    expect(await screen.findByText("Connect household")).toBeTruthy();
    expect(endHouseholdMembership).toHaveBeenCalledWith(session.memberId);
    expect(clearMobileSession).toHaveBeenCalledTimes(1);
    expect(revokeAndClearMobileSession).not.toHaveBeenCalled();
  } finally {
    if (prior === undefined) delete process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
    else process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = prior;
  }
});

test("authenticated session bootstrap drains the old household lifecycle before logout completes", async () => {
  const previousAuthenticatedSessions = process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
  process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = "true";
  const session = {
    token: "session-app-token",
    householdId: "household:app",
    memberId: "member:app",
  };
  const shutdown = jest.fn(async () => {});
  jest.mocked(loadMobileSession).mockResolvedValue(null);
  jest.mocked(installMobileSession).mockResolvedValue(session);
  jest.mocked(revokeAndClearMobileSession).mockResolvedValue(undefined);
  jest.mocked(createMobileHouseholdLifecycle).mockImplementation((bindings) => ({
    initialize: () => {
      bindings.onDatabase({ closeAsync: jest.fn() } as never);
      return () => {};
    },
    subscribeForeground: () => () => {},
    shutdown,
  }));

  try {
    render(<App />);
    expect(await screen.findByText("Connect household")).toBeTruthy();
    expect(createMobileHouseholdLifecycle).not.toHaveBeenCalled();
    fireEvent.changeText(await screen.findByLabelText("Household session token"), " session-app-token ");
    fireEvent.press(screen.getByLabelText("Connect"));

    expect(await screen.findByText("Kitchen")).toBeTruthy();
    expect(installMobileSession).toHaveBeenCalledWith(" session-app-token ");
    await waitFor(() => expect(createMobileHouseholdRuntime).toHaveBeenCalledWith(
      expect.anything(),
      { householdId: "household:app", memberId: "member:app" },
      expect.anything(),
    ));

    jest.mocked(fetchHouseholdMembers).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([
      { memberId: session.memberId, displayName: "Sam" },
      { memberId: "member:second", displayName: "Robin" },
    ]);
    fireEvent.press(screen.getByRole("button", { name: "Household" }));
    fireEvent.press(screen.getByRole("button", { name: "Show members" }));
    expect(await screen.findByText(/Could not load household members/)).toBeTruthy();
    fireEvent.press(screen.getByRole("button", { name: "Refresh members" }));
    expect(await screen.findByText("Sam (you)")).toBeTruthy();
    expect(screen.getByText("Robin")).toBeTruthy();
    expect(screen.queryByText(session.token)).toBeNull();
    fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
    fireEvent.press(screen.getByLabelText("Log out"));
    expect(await screen.findByText("Connect household")).toBeTruthy();
    expect(shutdown).toHaveBeenCalled();
    expect(revokeAndClearMobileSession).toHaveBeenCalledWith(session);
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(
      jest.mocked(revokeAndClearMobileSession).mock.invocationCallOrder[0],
    );
  } finally {
    if (previousAuthenticatedSessions === undefined) {
      delete process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
    } else {
      process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = previousAuthenticatedSessions;
    }
  }
});

test.each(["Retry saved session", "Cancel join"])("an interrupted join after restart offers %s without granting access", async action => {
  const prior = process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
  process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = "true";
  const claim = { joining: true as const, token: "p".repeat(43), apiBase: "https://grocehouse.test" };
  jest.mocked(loadMobileSession).mockResolvedValueOnce(claim);
  try {
    render(<App />);
    const button = await screen.findByLabelText(action);
    expect(screen.queryByText(claim.token)).toBeNull();
    expect(screen.queryByLabelText("Household session token")).toBeNull();
    expect(createMobileHouseholdLifecycle).not.toHaveBeenCalled();
    if (action === "Retry saved session") {
      jest.mocked(loadMobileSession).mockResolvedValueOnce({ token: claim.token, householdId: "home", memberId: "alex" });
      fireEvent.press(button);
      expect(await screen.findByText("Kitchen")).toBeTruthy();
      expect(forgetPendingJoin).not.toHaveBeenCalled();
    } else {
      jest.mocked(forgetPendingJoin).mockResolvedValueOnce("cleared");
      fireEvent.press(button);
      expect(await screen.findByLabelText("Household session token")).toBeTruthy();
      expect(forgetPendingJoin).toHaveBeenCalledWith(claim);
      expect(createMobileHouseholdLifecycle).not.toHaveBeenCalled();
    }
    expect(joinHousehold).not.toHaveBeenCalled();
    expect(previewInvitation).not.toHaveBeenCalled();
  } finally {
    if (prior === undefined) delete process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
    else process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = prior;
  }
});

test("retrying a saved session after startup failure never resubmits an invitation", async () => {
  const prior = process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
  process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = "true";
  const session = { token: "saved-claim", householdId: "home", memberId: "alex" };
  jest.mocked(loadMobileSession).mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(session);
  try {
    render(<App />);
    expect(await screen.findByText("Offline")).toBeTruthy();
    expect(createMobileHouseholdLifecycle).not.toHaveBeenCalled();
    fireEvent.press(screen.getByLabelText("Retry saved session"));
    expect(await screen.findByText("Kitchen")).toBeTruthy();
    expect(loadMobileSession).toHaveBeenCalledTimes(2);
    expect(joinHousehold).not.toHaveBeenCalled();
    expect(previewInvitation).not.toHaveBeenCalled();
    expect(installMobileSession).not.toHaveBeenCalled();
    expect(clearMobileSession).not.toHaveBeenCalled();
  } finally {
    if (prior === undefined) delete process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
    else process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = prior;
  }
});

test("a rejected saved session ends retry without opening the household", async () => {
  const prior = process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
  process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = "true";
  jest.mocked(loadMobileSession).mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(null);
  try {
    render(<App />);
    fireEvent.press(await screen.findByLabelText("Retry saved session"));
    await waitFor(() => expect(loadMobileSession).toHaveBeenCalledTimes(2));
    expect(await screen.findByLabelText("Household session token")).toBeTruthy();
    expect(screen.queryByLabelText("Retry saved session")).toBeNull();
    expect(screen.queryByText("Offline")).toBeNull();
    expect(createMobileHouseholdLifecycle).not.toHaveBeenCalled();
  } finally {
    if (prior === undefined) delete process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
    else process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = prior;
  }
});

test("authenticated bootstrap mounts the household runtime after persisted session validation", async () => {
  const previousAuthenticatedSessions = process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
  process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = "true";
  const session = {
    token: "session-restored-token",
    householdId: "household:restored",
    memberId: "member:restored",
  };
  jest.mocked(loadMobileSession).mockResolvedValue(session);

  try {
    render(<App />);

    expect(await screen.findByText("Kitchen")).toBeTruthy();
    await waitFor(() => expect(createMobileHouseholdRuntime).toHaveBeenCalledWith(
      expect.anything(),
      { householdId: "household:restored", memberId: "member:restored" },
      expect.anything(),
    ));
  } finally {
    if (previousAuthenticatedSessions === undefined) {
      delete process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
    } else {
      process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = previousAuthenticatedSessions;
    }
  }
});

test("foreground sync stays on the lifecycle instance that owns database shutdown", async () => {
  const initializedSubscribeForeground = jest.fn(() => () => {});
  const laterSubscribeForeground = jest.fn(() => () => {});
  let lifecycleCount = 0;

  jest.mocked(createMobileHouseholdLifecycle).mockImplementation((bindings) => {
    lifecycleCount += 1;
    const subscribeForeground = lifecycleCount === 1
      ? initializedSubscribeForeground
      : laterSubscribeForeground;
    return {
      initialize: () => {
        bindings.onDatabase({ closeAsync: jest.fn() } as never);
        return () => {};
      },
      subscribeForeground,
      shutdown: async () => {},
    };
  });

  render(<App />);
  expect(await screen.findByText("Kitchen")).toBeTruthy();
  await waitFor(() => expect(initializedSubscribeForeground).toHaveBeenCalledTimes(1));
  expect(laterSubscribeForeground).not.toHaveBeenCalled();
});

test("authenticated 401 drains the household lifecycle before clearing the rejected session", async () => {
  const previousAuthenticatedSessions = process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
  process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = "true";
  const session = {
    token: "session-rejected-token",
    householdId: "household:rejected",
    memberId: "member:rejected",
  };
  const shutdown = jest.fn(async () => {});
  jest.mocked(loadMobileSession).mockResolvedValue(session);
  jest.mocked(clearMobileSession).mockResolvedValue(undefined);
  jest.mocked(createMobileHouseholdLifecycle).mockImplementation((bindings) => ({
    initialize: () => {
      bindings.onDatabase({ closeAsync: jest.fn() } as never);
      return () => {};
    },
    subscribeForeground: () => () => {},
    shutdown,
  }));

  try {
    render(<App />);
    expect(await screen.findByText("Kitchen")).toBeTruthy();

    const rejection = new ApiRequestError("Authenticated session is invalid or expired", 401);
    act(() => rejectActiveMobileSession(rejection));

    expect(await screen.findByText("Connect household")).toBeTruthy();
    expect(await screen.findByText("Authenticated session is invalid or expired")).toBeTruthy();
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(clearMobileSession).toHaveBeenCalledTimes(1);
    expect(revokeAndClearMobileSession).not.toHaveBeenCalled();
    expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(
      jest.mocked(clearMobileSession).mock.invocationCallOrder[0],
    );
  } finally {
    if (previousAuthenticatedSessions === undefined) {
      delete process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS;
    } else {
      process.env.EXPO_PUBLIC_GROCERIES_AUTHENTICATED_SESSIONS = previousAuthenticatedSessions;
    }
  }
});

test("App restores a persisted household transfer attempt and clears it after resumed import", async () => {
  const attempt: HouseholdTransferImportAttempt = {
    fileUri: "file:///documents/household-transfer-imports/import-resume.json",
    sizeBytes: 2_048,
    sha256: "c".repeat(64),
    sessionId: "transfer-resume",
  };
  jest.mocked(readHouseholdTransferImportAttempt).mockResolvedValue(attempt);
  jest.mocked(importHouseholdTransferArchive).mockImplementation(async (identity, previousAttempt, onAttemptChange) => {
    expect(identity).toEqual({ kind: "legacy", access: { householdId: "household:legacy", memberId: "member:legacy" } });
    expect(previousAttempt).toEqual(attempt);
    await onAttemptChange(null);
    return { insertedRecords: 2, existingRecords: 1 };
  });

  render(<App />);
  await waitFor(() => expect(readHouseholdTransferImportAttempt).toHaveBeenCalledWith(
    expect.anything(),
    { householdId: "household:legacy", memberId: "member:legacy" },
  ));
  fireEvent.press(screen.getByRole("button", { name: "Household" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Resume import" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Resume import" }));

  await waitFor(() => expect(importHouseholdTransferArchive).toHaveBeenCalledTimes(1));
  expect(clearHouseholdTransferImportAttempt).toHaveBeenCalledWith(
    expect.anything(),
    { householdId: "household:legacy", memberId: "member:legacy" },
  );
  expect(saveHouseholdTransferImportAttempt).not.toHaveBeenCalled();
  expect(refreshLocal).toHaveBeenCalledTimes(1);
  expect(refreshRemote).toHaveBeenCalledTimes(1);
  expect(refreshLocal.mock.invocationCallOrder[0]).toBeLessThan(refreshRemote.mock.invocationCallOrder[0]);
});

test("App persists a new household transfer attempt before offering resume", async () => {
  const attempt: HouseholdTransferImportAttempt = {
    fileUri: "file:///documents/household-transfer-imports/import-new.json",
    sizeBytes: 4_096,
    sha256: "d".repeat(64),
    sessionId: "transfer-new",
  };
  jest.mocked(importHouseholdTransferArchive).mockImplementation(async (identity, previousAttempt, onAttemptChange) => {
    expect(identity).toEqual({ kind: "legacy", access: { householdId: "household:legacy", memberId: "member:legacy" } });
    expect(previousAttempt).toBeNull();
    await onAttemptChange(attempt);
    return null;
  });

  render(<App />);
  await waitFor(() => expect(readHouseholdTransferImportAttempt).toHaveBeenCalledTimes(1));
  fireEvent.press(screen.getByRole("button", { name: "Household" }));
  fireEvent.press(screen.getByRole("button", { name: "Import household archive" }));

  await waitFor(() => expect(saveHouseholdTransferImportAttempt).toHaveBeenCalledWith(
    expect.anything(),
    { householdId: "household:legacy", memberId: "member:legacy" },
    attempt,
  ));
  expect(screen.getByRole("button", { name: "Resume import" })).toBeTruthy();
});

test("App ignores a stale restored transfer attempt after a newer import attempt is persisted", async () => {
  const restoredAttempt: HouseholdTransferImportAttempt = {
    fileUri: "file:///documents/household-transfer-imports/import-stale.json",
    sizeBytes: 2_048,
    sha256: "c".repeat(64),
    sessionId: "transfer-stale",
  };
  const newerAttempt: HouseholdTransferImportAttempt = {
    fileUri: "file:///documents/household-transfer-imports/import-newer.json",
    sizeBytes: 4_096,
    sha256: "d".repeat(64),
    sessionId: "transfer-newer",
  };
  let resolveRestoredAttempt!: (attempt: HouseholdTransferImportAttempt | null) => void;
  const restoredAttemptPromise = new Promise<HouseholdTransferImportAttempt | null>((resolve) => {
    resolveRestoredAttempt = resolve;
  });
  jest.mocked(readHouseholdTransferImportAttempt).mockReturnValueOnce(restoredAttemptPromise);
  jest.mocked(importHouseholdTransferArchive).mockImplementation(async (identity, previousAttempt, onAttemptChange) => {
    expect(identity).toEqual({ kind: "legacy", access: { householdId: "household:legacy", memberId: "member:legacy" } });
    if (!previousAttempt) await onAttemptChange(newerAttempt);
    return null;
  });

  render(<App />);
  await waitFor(() => expect(readHouseholdTransferImportAttempt).toHaveBeenCalledTimes(1));
  fireEvent.press(screen.getByRole("button", { name: "Household" }));
  fireEvent.press(screen.getByRole("button", { name: "Import household archive" }));
  await waitFor(() => expect(saveHouseholdTransferImportAttempt).toHaveBeenCalledWith(
    expect.anything(),
    { householdId: "household:legacy", memberId: "member:legacy" },
    newerAttempt,
  ));

  await act(async () => {
    resolveRestoredAttempt(restoredAttempt);
    await restoredAttemptPromise;
  });
  fireEvent.press(screen.getByRole("button", { name: "Resume import" }));

  await waitFor(() => expect(importHouseholdTransferArchive).toHaveBeenCalledTimes(2));
  expect(jest.mocked(importHouseholdTransferArchive).mock.calls[1]?.[1]).toEqual(newerAttempt);
});

test("a committed cook invalidates the old preview even when optional preview refresh fails", async () => {
  const actionFeedback = jest.mocked(useMobileActionFeedback)();
  const previewImplementation = jest.mocked(previewRecipeVersion).getMockImplementation()!;
  let failNextPreview = false;
  jest.mocked(previewRecipeVersion).mockImplementation(async (...args) => {
    if (failNextPreview) {
      failNextPreview = false;
      throw new Error("preview refresh failed");
    }
    return previewImplementation(...args);
  });
  jest.mocked(useMobileActionFeedback).mockReturnValue({
    ...actionFeedback,
    runBusy: async (work) => {
      try {
        await work();
        return true;
      } catch {
        return false;
      }
    },
  });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Preview Pantry bowl" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook Pantry bowl" })).toBeTruthy());
  fireEvent.changeText(screen.getByLabelText("Actual amount used for Whole milk (ingredient-1)"), "2");
  fireEvent.press(screen.getByRole("button", { name: "Update preview with reviewed amounts" }));
  await waitFor(() => expect(screen.getByText("Use 2× from Whole milk")).toBeTruthy());

  failNextPreview = true;
  fireEvent.press(screen.getByRole("button", { name: "Cook Pantry bowl" }));
  await waitFor(() => expect(cookRecipeVersion).toHaveBeenCalledTimes(1));
  const firstCook = jest.mocked(cookRecipeVersion).mock.calls[0];

  await waitFor(() => expect(setActionMessage).toHaveBeenCalledWith("Cooked Pantry bowl. Recipe previews need refresh."));
  expect(screen.queryByRole("button", { name: "Cook Pantry bowl" })).toBeNull();
  expect(cookRecipeVersion).toHaveBeenCalledTimes(1);
  expect(jest.mocked(enqueueOperation).mock.calls[0]?.[2].payload).toEqual({
    action: "cook", recipeId: "recipe-app", recipeVersion: 1, request: firstCook[2],
  });
  expect(jest.mocked(enqueueOperation).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(cookRecipeVersion).mock.invocationCallOrder[0]!);
  expect(firstCook[2]).toEqual(expect.objectContaining({
    operationId: expect.stringMatching(/^recipe-cook-/),
    overrides: [{
      ingredientPath: ["ingredient-1"],
      quantity: { value: 2, unit: "piece" },
    }],
    inputs: [expect.objectContaining({ expectedRemaining: 3, quantity: 2 })],
  }));
  await waitFor(() => expect(screen.getAllByText("Enough stock").length).toBeGreaterThan(0));
});

test("cooking requires explicit disposal of a rejected linked-use request before a new selection", async () => {
  const householdState = jest.mocked(useMobileHouseholdState)();
  const actionFeedback = jest.mocked(useMobileActionFeedback)();
  const priorUse: MovementItem = {
    id: "movement-prior-app",
    kind: "consume",
    operationId: "operation-prior-app",
    lotId: pantryItem.lotId,
    productId: pantryItem.productId,
    displayName: pantryItem.displayName,
    quantity: 1,
    unit: "piece",
    occurredAt: "2026-11-25T18:00:00.000Z",
  };
  householdState.movements = [priorUse];
  jest.mocked(useMobileActionFeedback).mockReturnValue({
    ...actionFeedback,
    runBusy: async (work) => {
      try {
        await work();
        return true;
      } catch {
        return false;
      }
    },
  });
  jest.mocked(cookRecipeVersion)
    .mockRejectedValueOnce(new ApiRequestError("Movement is already linked", 409))
    .mockResolvedValueOnce({
      result: {
        preparationId: "preparation-app",
        recipeId: "recipe-app",
        recipeVersion: 1,
        servings: 1,
        status: "exact",
        output: { quantity: 1, unit: "piece" },
      },
      pantry: [],
    });

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Preview Pantry bowl" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  await waitFor(() => expect(screen.getByRole("button", {
    name: `Link prior use of 1× ${priorUse.displayName} from ${priorUse.occurredAt}`,
  })).toBeTruthy());

  fireEvent.press(screen.getByRole("button", {
    name: `Link prior use of 1× ${priorUse.displayName} from ${priorUse.occurredAt}`,
  }));
  fireEvent.press(screen.getByRole("button", { name: "Cook Pantry bowl" }));
  await waitFor(() => expect(cookRecipeVersion).toHaveBeenCalledTimes(1));
  const firstRequest = jest.mocked(cookRecipeVersion).mock.calls[0]![2];
  expect(firstRequest.inputs).toEqual([{
    ingredientPath: ["ingredient-1"],
    linkedMovementId: priorUse.id,
  }]);

  await waitFor(() => expect(screen.getByText(/Resolve the queued cooking or prepared-dish change/)).toBeTruthy());
  expect(screen.queryByRole("button", { name: "Cook Pantry bowl" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  fireEvent.press(screen.getByRole("button", { name: "Discard failed change and continue" }));
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Preview Pantry bowl" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook Pantry bowl" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Cook Pantry bowl" }));
  await waitFor(() => expect(cookRecipeVersion).toHaveBeenCalledTimes(2));
  const secondRequest = jest.mocked(cookRecipeVersion).mock.calls[1]![2];
  expect(secondRequest.operationId).not.toBe(firstRequest.operationId);
  expect(secondRequest.inputs).toEqual([{
    ingredientPath: ["ingredient-1"],
    lotId: pantryItem.lotId,
    expectedRemaining: pantryItem.remaining,
    quantity: 1,
    unit: "piece",
  }]);
});

test("prepared dish freeze sends current remaining state and reconciles storage location", async () => {
  jest.mocked(fetchPreparedDishes)
    .mockResolvedValueOnce([preparedDish])
    .mockResolvedValueOnce([{ ...preparedDish, location: "freezer" }]);

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText("Stored · fridge")).toBeTruthy());

  fireEvent.press(screen.getByRole("button", { name: "Freeze remaining Pantry bowl" }));

  await waitFor(() => expect(freezePreparedDish).toHaveBeenCalledWith("preparation-app", {
    operationId: expect.stringMatching(/^prepared-dish-freeze-/),
    eventAt: expect.any(String),
    expectedRemaining: 1,
  }));
  await waitFor(() => expect(fetchPreparedDishes).toHaveBeenCalledTimes(2));
  expect(refreshRemote).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.getByText("Stored · freezer")).toBeTruthy());
  expect(screen.getByRole("button", { name: "Freeze remaining Pantry bowl" })).toBeDisabled();
});

test("freezing retries the original request while a committed move is still reconciling", async () => {
  const actionFeedback = jest.mocked(useMobileActionFeedback)();
  jest.mocked(useMobileActionFeedback).mockReturnValue({
    ...actionFeedback,
    runBusy: async (work) => {
      try {
        await work();
        return true;
      } catch {
        return false;
      }
    },
  });
  jest.mocked(fetchPreparedDishes)
    .mockResolvedValueOnce([preparedDish])
    .mockRejectedValueOnce(new Error("prepared dish refresh failed"))
    .mockResolvedValueOnce([{ ...preparedDish, location: "freezer" }]);

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText("Stored · fridge")).toBeTruthy());

  fireEvent.press(screen.getByRole("button", { name: "Freeze remaining Pantry bowl" }));
  await waitFor(() => expect(freezePreparedDish).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(fetchPreparedDishes).toHaveBeenCalledTimes(2));
  const firstFreeze = jest.mocked(freezePreparedDish).mock.calls[0];

  await waitFor(() => expect(screen.getByText(/Resolve the queued cooking or prepared-dish change/)).toBeTruthy());
  expect(screen.queryByRole("button", { name: "Freeze remaining Pantry bowl" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  fireEvent.press(screen.getByRole("button", { name: "Retry queued changes · 1" }));


  await waitFor(() => expect(freezePreparedDish).toHaveBeenCalledTimes(2));
  expect(jest.mocked(freezePreparedDish).mock.calls[1]).toEqual(firstFreeze);
  expect(firstFreeze?.[1]).toEqual(expect.objectContaining({
    operationId: expect.stringMatching(/^prepared-dish-freeze-/),
    eventAt: expect.any(String),
    expectedRemaining: 1,
  }));
  await waitFor(() => expect(fetchPreparedDishes).toHaveBeenCalledTimes(3));
  expect(enqueueOperation).toHaveBeenCalledTimes(1);
});

test("prepared dish meal and close actions send current remaining state and reconcile", async () => {
  jest.mocked(fetchPreparedDishes)
    .mockResolvedValueOnce([preparedDish])
    .mockResolvedValueOnce([{ ...preparedDish, remaining: 0.5, eaten: 0.5 }])
    .mockResolvedValueOnce([]);

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByLabelText("Eaten amount for Pantry bowl")).toBeTruthy());

  fireEvent.changeText(screen.getByLabelText("Eaten amount for Pantry bowl"), "0.5");
  fireEvent.press(screen.getByRole("button", { name: "Record eaten amount for Pantry bowl" }));

  await waitFor(() => expect(eatPreparedDish).toHaveBeenCalledWith("preparation-app", {
    operationId: expect.stringMatching(/^prepared-dish-eat-/),
    eventAt: expect.any(String),
    expectedRemaining: 1,
    quantity: 0.5,
    unit: "piece",
  }));
  await waitFor(() => expect(fetchPreparedDishes).toHaveBeenCalledTimes(2));
  expect(refreshRemote).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.getByText("Prepared 1× · 0.5× remaining")).toBeTruthy());

  fireEvent.press(screen.getByRole("button", { name: "Close Pantry bowl and discard remainder" }));

  await waitFor(() => expect(closePreparedDish).toHaveBeenCalledWith("preparation-app", {
    operationId: expect.stringMatching(/^prepared-dish-close-/),
    eventAt: expect.any(String),
    expectedRemaining: 0.5,
  }));
  await waitFor(() => expect(fetchPreparedDishes).toHaveBeenCalledTimes(3));
  expect(refreshRemote).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(screen.getByText("No active prepared dishes.")).toBeTruthy());
});

test("ambiguous meal request blocks another meal until the original request is recovered", async () => {
  const actionFeedback = jest.mocked(useMobileActionFeedback)();
  jest.mocked(useMobileActionFeedback).mockReturnValue({
    ...actionFeedback,
    runBusy: async (work) => {
      try {
        await work();
        return true;
      } catch {
        return false;
      }
    },
  });
  jest.mocked(eatPreparedDish).mockRejectedValueOnce(new Error("meal request rejected"));

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByLabelText("Eaten amount for Pantry bowl")).toBeTruthy());
  fireEvent.changeText(screen.getByLabelText("Eaten amount for Pantry bowl"), "0.5");

  fireEvent.press(screen.getByRole("button", { name: "Record eaten amount for Pantry bowl" }));
  await waitFor(() => expect(eatPreparedDish).toHaveBeenCalledTimes(1));
  const firstRequest = jest.mocked(eatPreparedDish).mock.calls[0]![1];

  await waitFor(() => expect(screen.getByText(/Resolve the queued cooking or prepared-dish change/)).toBeTruthy());
  expect(screen.queryByRole("button", { name: "Assign Pantry bowl meal to Housemate" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByText(/Resolve the queued cooking or prepared-dish change/)).toBeTruthy());
  expect(eatPreparedDish).toHaveBeenCalledTimes(1);
  expect(enqueueOperation).toHaveBeenCalledTimes(1);
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  fireEvent.press(screen.getByRole("button", { name: "Retry queued changes · 1" }));
  await waitFor(() => expect(eatPreparedDish).toHaveBeenCalledTimes(2));
  expect(jest.mocked(eatPreparedDish).mock.calls[1]![1]).toEqual(firstRequest);
});

test("eating retries the original request while a committed meal is still reconciling", async () => {
  const actionFeedback = jest.mocked(useMobileActionFeedback)();
  jest.mocked(useMobileActionFeedback).mockReturnValue({
    ...actionFeedback,
    runBusy: async (work) => {
      try {
        await work();
        return true;
      } catch {
        return false;
      }
    },
  });
  jest.mocked(fetchPreparedDishes)
    .mockResolvedValueOnce([preparedDish])
    .mockRejectedValueOnce(new Error("prepared dish refresh failed"))
    .mockResolvedValueOnce([{ ...preparedDish, remaining: 0.5, eaten: 0.5 }]);

  render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByLabelText("Eaten amount for Pantry bowl")).toBeTruthy());
  fireEvent.changeText(screen.getByLabelText("Eaten amount for Pantry bowl"), "0.5");

  fireEvent.press(screen.getByRole("button", { name: "Record eaten amount for Pantry bowl" }));
  await waitFor(() => expect(eatPreparedDish).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(fetchPreparedDishes).toHaveBeenCalledTimes(2));
  const firstMeal = jest.mocked(eatPreparedDish).mock.calls[0];

  await waitFor(() => expect(screen.getByText(/Resolve the queued cooking or prepared-dish change/)).toBeTruthy());
  expect(screen.queryByRole("button", { name: "Record eaten amount for Pantry bowl" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  fireEvent.press(screen.getByRole("button", { name: "Retry queued changes · 1" }));


  await waitFor(() => expect(eatPreparedDish).toHaveBeenCalledTimes(2));
  expect(jest.mocked(eatPreparedDish).mock.calls[1]).toEqual(firstMeal);
  expect(firstMeal[1]).toEqual(expect.objectContaining({
    operationId: expect.stringMatching(/^prepared-dish-eat-/),
    eventAt: expect.any(String),
    expectedRemaining: 1,
    quantity: 0.5,
    unit: "piece",
  }));
  await waitFor(() => expect(fetchPreparedDishes).toHaveBeenCalledTimes(3));
  expect(enqueueOperation).toHaveBeenCalledTimes(1);
});

test("hardware Back closes the receipt scanner after a parent rerender and keeps review open", async () => {
  const receiptState = jest.mocked(useMobileReceiptState)();
  const draft = receiptDraft();
  jest.mocked(useMobileReceiptState).mockReturnValue({
    ...receiptState,
    draft: {
      ...draft,
      lines: draft.lines.map((line) => ({ ...line, productId: `ocr:${line.id}` })),
    },
  });
  const view = render(<App />);

  await waitFor(() => expect(screen.getByRole("button", { name: "Resume review" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Resume review" }));
  await waitFor(() => expect(screen.getByRole("header", { name: "Review receipt" })).toBeTruthy());

  fireEvent.press(screen.getByRole("button", { name: /Review product matches/ }));
  fireEvent.press(screen.getByRole("button", { name: "Match product for Whole milk" }));
  fireEvent.press(screen.getByRole("button", { name: "Scan barcode for Whole milk" }));
  await waitFor(() => expect(screen.getByTestId("barcode-camera")).toBeTruthy());

  view.rerender(<App />);
  expect(pressHardwareBack()).toBe(true);

  expect(screen.queryByTestId("barcode-camera")).toBeNull();
  expect(screen.getByRole("header", { name: "Review receipt" })).toBeTruthy();
});
