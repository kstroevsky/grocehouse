import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { eur, type ReceiptLineCandidate, type StocktakeSession } from "@groceries/domain";
import { useCameraPermissions } from "expo-camera";
import { useState } from "react";
import { BackHandler } from "react-native";
import App from "../App";
import {
  cookRecipeVersion,
  fetchPreparedDishes,
  fetchRecipes,
  previewRecipeVersion,
  saveRecipeVersion,
  type PantryItem,
  type ProductDetail,
  type ReviewDraft,
} from "../src/api";
import { createMobileHouseholdLifecycle } from "../src/household/mobileHouseholdLifecycle";
import { createMobileHouseholdRuntime } from "../src/household/mobileHouseholdRuntime";
import { useMobileHouseholdState } from "../src/household/mobileHouseholdState";
import { createMobileInventoryActions } from "../src/inventory/mobileInventory";
import { useMobileInventoryUiState } from "../src/inventory/mobileInventoryUiState";
import type { ReceiptSessionRow } from "../src/localDb/receiptSessions";
import { createMobileQueuedChangesActions } from "../src/offline/mobileQueuedChanges";
import { useProductWorkflow } from "../src/products/productWorkflow";
import { createMobileReceiptRuntime } from "../src/receipts/mobileReceiptRuntime";
import { useMobileReceiptState } from "../src/receipts/mobileReceiptState";
import { useReceiptReviewUiState } from "../src/receipts/review/receiptReviewUiState";
import { createMobileStocktakeActions } from "../src/stocktake/mobileStocktake";
import { useMobileActionFeedback } from "../src/ui/mobileActionFeedback";

jest.mock("../src/household/mobileHouseholdLifecycle", () => ({ createMobileHouseholdLifecycle: jest.fn() }));
jest.mock("../src/api/recipes", () => ({
  cookRecipeVersion: jest.fn(),
  fetchRecipes: jest.fn(),
  previewRecipeVersion: jest.fn(),
  saveRecipeVersion: jest.fn(),
}));
jest.mock("../src/api/preparations", () => ({ fetchPreparedDishes: jest.fn() }));
jest.mock("../src/household/mobileHouseholdRuntime", () => ({ createMobileHouseholdRuntime: jest.fn() }));
jest.mock("../src/household/mobileHouseholdState", () => ({ useMobileHouseholdState: jest.fn() }));
jest.mock("../src/inventory/mobileInventory", () => ({ createMobileInventoryActions: jest.fn() }));
jest.mock("../src/inventory/mobileInventoryUiState", () => ({ useMobileInventoryUiState: jest.fn() }));
jest.mock("../src/offline/mobileQueuedChanges", () => ({ createMobileQueuedChangesActions: jest.fn() }));
jest.mock("../src/products/productWorkflow", () => ({ useProductWorkflow: jest.fn() }));
jest.mock("../src/receipts/intake/receiptSource", () => ({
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
const refreshRemote = jest.fn(async () => {});

const pantryItem: PantryItem = {
  lotId: "lot-milk",
  productId: "product-milk",
  displayName: "Whole milk",
  remaining: 3,
  acquired: 3,
  unit: "piece",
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
  hardwareBackHandlers = [];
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
  jest.mocked(fetchPreparedDishes).mockResolvedValue([
    {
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
      preparedAt: "2026-11-25T20:00:00.000Z",
      preparedByMemberId: "member-app",
      active: true,
      explicitlyClosed: false,
    },
  ]);
  jest.mocked(previewRecipeVersion).mockImplementation(async (recipeId, version, servings) => ({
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
        required: { value: 1, unit: "piece" },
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
    setMessage: jest.fn(),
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

  jest.mocked(createMobileHouseholdRuntime).mockReturnValue({
    replayQueuedOperations: jest.fn(async () => ({ succeeded: 0, failed: 0 })),
    replayThroughOperation: jest.fn(async () => null),
    refreshLocal: jest.fn(async () => {}),
    refreshHouseholdPantry: jest.fn(async () => {}),
    refreshRemote,
    synchronizeHouseholdState: jest.fn(async () => ({ succeeded: 0, failed: 0 })),
    refreshAfterFailedOperation: jest.fn(async () => {}),
  });
  jest.mocked(createMobileHouseholdLifecycle).mockImplementation((bindings) => ({
    initialize: () => {
      bindings.onDatabase({ closeAsync: jest.fn() } as never);
      return () => {};
    },
    subscribeForeground: () => () => {},
  }));

  jest.mocked(createMobileInventoryActions).mockReturnValue({
    applyStockAction: jest.fn(),
    markLotOpened: jest.fn(),
    savePrintedExpiry: jest.fn(),
    assessLotFreshness: jest.fn(),
    applyStockCorrection: jest.fn(),
    undoLast: jest.fn(),
  });
  jest.mocked(createMobileQueuedChangesActions).mockReturnValue({
    discardFailedQueuedChange: jest.fn(),
    retryQueuedChanges: jest.fn(),
    syncHouseholdNow: jest.fn(),
  });
  jest.mocked(createMobileStocktakeActions).mockReturnValue({
    start: jest.fn(),
    reviewItem: jest.fn(),
    cancel: jest.fn(),
    apply: jest.fn(),
  });

  jest.mocked(createMobileReceiptRuntime).mockImplementation((_db, _access, _household, bindings) => ({
    mediaActions: {
      analyzeReceipt: jest.fn(),
      chooseReceipt: jest.fn(),
      takeReceipt: jest.fn(),
      chooseReceiptReplacement: jest.fn(),
      chooseRecoveryPhoto: jest.fn(),
      takeRecoveryPhoto: jest.fn(),
      submitRecoveryUpload: jest.fn(async () => false),
    },
    reviewActions: {
      refreshRecoveryEvidence: jest.fn(async () => false),
      assignRecoveryEvidence: jest.fn(async () => false),
      rejectRecoveryEvidence: jest.fn(async () => false),
      saveReviewedAmount: jest.fn(),
      rememberProductIdentity: jest.fn(),
      rememberGenericProductIdentity: jest.fn(),
      matchProductIdentity: jest.fn(),
      lookupProductBarcode: jest.fn(),
      searchExternalProducts: jest.fn(async () => []),
      chooseExternalProduct: jest.fn(),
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
  render(<App />);

  await waitFor(() => expect(screen.getByRole("button", { name: "Add purchase" })).toBeEnabled());
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "History" }));
  expect(screen.getByRole("header", { name: "History" })).toBeTruthy();
  expect(pressHardwareBack()).toBe(true);
  expect(screen.getByRole("header", { name: "Kitchen" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("header", { name: "Cook" })).toBeTruthy());
  expect(fetchRecipes).toHaveBeenCalledTimes(1);
  expect(fetchPreparedDishes).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Prepared 1× · 1× remaining")).toBeTruthy();
  await waitFor(() => expect(screen.getByRole("button", { name: "Preview Pantry bowl" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  await waitFor(() => expect(saveRecipeVersion).toHaveBeenCalledWith(expect.objectContaining({
    id: "mobile:Pantry recipe",
    version: 4,
    name: "Pantry recipe",
  })));
  await waitFor(() => expect(previewRecipeVersion).toHaveBeenCalledWith("mobile:Pantry recipe", 4, 1));
  expect(fetchRecipes).toHaveBeenCalledTimes(2);
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  await waitFor(() => expect(screen.getByText("Enough stock")).toBeTruthy());
  expect(previewRecipeVersion).toHaveBeenCalledWith("recipe-app", 1, 1);
  expect(screen.getByText("Use 1× from Whole milk")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Cook Pantry bowl" }));
  await waitFor(() => expect(cookRecipeVersion).toHaveBeenCalledWith("recipe-app", 1, {
    operationId: expect.stringMatching(/^recipe-cook-/),
    servings: 1,
    inputs: [{
      ingredientPath: ["ingredient-1"],
      lotId: pantryItem.lotId,
      expectedRemaining: pantryItem.remaining,
      quantity: 1,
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
});

test("cooking retries the original request while a committed cook is still reconciling", async () => {
  const householdState = jest.mocked(useMobileHouseholdState)();
  const actionFeedback = jest.mocked(useMobileActionFeedback)();
  const previewImplementation = jest.mocked(previewRecipeVersion).getMockImplementation()!;
  let previewCalls = 0;
  jest.mocked(previewRecipeVersion).mockImplementation(async (...args) => {
    previewCalls += 1;
    if (previewCalls === 2) throw new Error("preview refresh failed");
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

  const view = render(<App />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeEnabled());
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Preview Pantry bowl" })).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Preview Pantry bowl" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Cook Pantry bowl" })).toBeTruthy());

  fireEvent.press(screen.getByRole("button", { name: "Cook Pantry bowl" }));
  await waitFor(() => expect(cookRecipeVersion).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(previewRecipeVersion).toHaveBeenCalledTimes(2));
  const firstCook = jest.mocked(cookRecipeVersion).mock.calls[0];

  householdState.pantry = [{ ...pantryItem, remaining: 2 }];
  view.rerender(<App />);
  expect(screen.getByText("Use 1× from Whole milk")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Cook Pantry bowl" }));

  await waitFor(() => expect(cookRecipeVersion).toHaveBeenCalledTimes(2));
  expect(jest.mocked(cookRecipeVersion).mock.calls[1]).toEqual(firstCook);
  expect(firstCook[2]).toEqual(expect.objectContaining({
    operationId: expect.stringMatching(/^recipe-cook-/),
    inputs: [expect.objectContaining({ expectedRemaining: 3 })],
  }));
  await waitFor(() => expect(previewRecipeVersion).toHaveBeenCalledTimes(3));
});

test("hardware Back closes the receipt scanner after a parent rerender and keeps review open", async () => {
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
