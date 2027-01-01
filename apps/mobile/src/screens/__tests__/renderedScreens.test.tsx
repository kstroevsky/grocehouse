import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { eur, type ReceiptLineCandidate, type RecipeDefinition, type StocktakeSession } from "@groceries/domain";
import { AppState, Image, ScrollView, SectionList, View } from "react-native";
import type { MovementItem, PantryItem, PreparedDishDetail, PreparedDishSummary, PriceHistoryItem, ProductDetail, RecipePreview, ReviewDraft, ShoppingIntent } from "../../api";
import { MISSING_RECEIPT_SOURCE_URI } from "../../localDb/receiptSessionSource";
import type { OutboxRow, ReceiptSessionRow } from "../../localDb";
import type { OutboxRecord } from "../../offline/outbox";
import { createStocktakeActions, type StocktakeActionsRuntime } from "../../stocktake/stocktakeActions";
import { parseStocktakeCount } from "../../stocktake/stocktakeScreenModel";
import { createStocktakeWorkflow, type StocktakeWorkflowRuntime } from "../../stocktake/stocktakeWorkflow";
import { HistoryScreen, StatisticsScreen } from "../historyScreen";
import { KitchenScreen } from "../kitchenScreen";
import { ProductDetailScreen } from "../productDetailScreen";
import { ReceiptIntakeScreen } from "../receiptIntakeScreen";
import { ReceiptReviewScreen } from "../receiptReviewScreen";
import { ReceiptQuantityEditor } from "../../receipts/review/receiptQuantityEditor";
import { StocktakeScreen } from "../stocktakeScreen";
import { CookScreen, deriveCookInputs, eligiblePriorUseMovements, rankRecipeSuggestions } from "../cookScreen";
import { HouseholdTransferScreen } from "../householdTransferScreen";

jest.mock("expo-camera", () => {
  const React = require("react");
  const { View } = require("react-native");
  const grantedPermission = {
    granted: true,
    status: "granted",
    canAskAgain: true,
    expires: "never",
  };
  return {
    CameraView: (props: object) => React.createElement(View, { ...props, testID: "barcode-camera" }),
    useCameraPermissions: () => [
      grantedPermission,
      jest.fn(async () => grantedPermission),
      jest.fn(async () => grantedPermission),
    ],
  };
});

function packagedProductDetail(barcode?: string): ProductDetail {
  return {
    product: {
      id: "product-milk",
      kind: "packaged",
      displayName: "Whole milk",
      ...(barcode ? { barcode } : {}),
    },
    publicPrices: [],
    fields: [],
  };
}

function readyReceiptDraft(): ReviewDraft {
  const line: ReceiptLineCandidate = {
    id: "line-milk",
    sequence: 1,
    rawText: "Whole milk",
    role: "stock",
    paidAmount: eur(199),
    productId: "product-milk",
    acquisitionQuantity: { value: 1, unit: "piece" },
    priceBasis: { kind: "line", paid: eur(199) },
  };
  return {
    id: "draft-rendered",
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

function receiptSessionForRender(status: ReceiptSessionRow["status"] = "selected"): ReceiptSessionRow {
  return {
    id: "session-rendered",
    source_uri: "file:///missing-receipt.jpg",
    source_name: "missing-receipt.jpg",
    fixture_id: null,
    server_draft_id: status === "review" ? "draft-rendered" : null,
    status,
    confirm_operation_id: status === "review" ? "confirm:draft-rendered" : null,
    updated_at: "2026-11-24T08:00:00.000Z",
  };
}

function openStocktake(): StocktakeSession {
  return {
    id: "stocktake-rendered",
    state: "open",
    createdAt: "2026-11-24T08:00:00.000Z",
    items: [{
      id: "item-milk",
      lotId: "lot-milk",
      productId: "product-milk",
      displayName: "Whole milk",
      expectedRemaining: 3,
      unit: "piece",
      state: "unseen",
    }],
  };
}

type KitchenProps = Parameters<typeof KitchenScreen>[0];

function pantryItem(index: number): PantryItem {
  return {
    lotId: `lot-${index}`,
    productId: `product-${index}`,
    displayName: `Pantry item ${index}`,
    remaining: index + 1,
    acquired: index + 1,
    unit: "piece",
  };
}

function recipeSuggestionPreview(
  id: string,
  name: string,
  missing: number | null,
): RecipePreview {
  return {
    recipe: { id, version: 1, name },
    servings: 1,
    availability: {
      status: missing === null ? "incomplete" : "exact",
      issues: [],
      demands: [{
        ingredientPath: ["ingredient-1"],
        productId: "product-1",
        required: { value: 2, unit: "piece" },
        available: { value: missing === null ? 0 : 2 - missing, unit: "piece" },
        missing: missing === null ? null : { value: missing, unit: "piece" },
        status: missing === null ? "incomplete" : "exact",
        candidateLots: missing === 0 ? [{
          lotId: "lot-1",
          remaining: { value: 2, unit: "piece", dimension: "count" },
          conversion: { status: "exact", input: { value: 2, unit: "piece" }, output: { value: 2, unit: "piece" }, path: [] },
        }] : [],
        conversionGapLotIds: missing === null ? ["lot-unresolved"] : [],
      }],
    },
  };
}

const currentMemberId = "member-rendered";
const householdMembers = [
  { memberId: currentMemberId, displayName: "Current member" },
  { memberId: "member-housemate", displayName: "Housemate" },
];

function failedStockOperation(): OutboxRow {
  return {
    operation_id: "operation-failed-stock",
    kind: "stock_action",
    payload_json: "{}",
    payload_hash: "fnv1a32:00000000",
    event_at: "2026-11-24T08:00:00.000Z",
    state: "failed",
    attempts: 1,
    last_error: null,
    next_retry_at: null,
  };
}

function kitchenProps(overrides: Partial<KitchenProps> = {}): KitchenProps {
  return {
    databaseReady: true,
    busy: false,
    session: null,
    stocktake: null,
    failedOperations: [],
    message: null,
    error: null,
    pantry: [],
    correctionInputs: {},
    expiryInputs: {},
    canUndo: false,
    pending: 0,
    failedQueued: 0,
    schema: "6",
    onShowHistory: jest.fn(),
    onShowLotHistory: jest.fn(),
    onShowStatistics: jest.fn(),
    onShowTransfer: jest.fn(),
    onShowCook: jest.fn(),
    onShowRestock: jest.fn(),
    onAddPurchase: jest.fn(),
    onTakeReceipt: jest.fn(),
    onChooseReceipt: jest.fn(),
    onResumeReview: jest.fn(),
    onResumeStocktake: jest.fn(),
    onStartStocktake: jest.fn(),
    onDiscardFailedChange: jest.fn(),
    onOpenProductDetail: jest.fn(),
    onStockAction: jest.fn(),
    onRelocateLot: jest.fn(),
    onMarkOpened: jest.fn(),
    onExpiryInputChange: jest.fn(),
    onSavePrintedExpiry: jest.fn(),
    onAssessFreshness: jest.fn(),
    onCorrectionInputChange: jest.fn(),
    onApplyCorrection: jest.fn(),
    onUndoLast: jest.fn(),
    onRetryQueuedChanges: jest.fn(),
    onSyncHousehold: jest.fn(),
    ...overrides,
  };
}

test("kitchen exposes navigation and database readiness through the rendered controls", () => {
  const onShowHistory = jest.fn();
  const onShowStatistics = jest.fn();
  const onShowTransfer = jest.fn();
  const onShowCook = jest.fn();
  const onShowRestock = jest.fn();
  const onAddPurchase = jest.fn();
  const onStartStocktake = jest.fn();
  const commonProps = kitchenProps({
    onShowHistory,
    onShowStatistics,
    onShowTransfer,
    onShowCook,
    onShowRestock,
    onAddPurchase,
    onStartStocktake,
  });
  const view = render(<KitchenScreen {...commonProps} databaseReady={false} />);

  expect(screen.getByText("No stock yet. Add a receipt or start a photo stocktake to review found items.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Start whole-pantry stocktake" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Add purchase" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Cook from pantry" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Shopping" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Statistics" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "History" })).toHaveStyle({ minHeight: 48, minWidth: 48 });
  expect(screen.getByRole("button", { name: "Household" })).toHaveStyle({ minHeight: 48, minWidth: 48 });
  fireEvent.press(screen.getByRole("button", { name: "Household" }));
  expect(onShowTransfer).toHaveBeenCalledTimes(1);
  fireEvent.press(screen.getByRole("button", { name: "History" }));
  expect(onShowHistory).toHaveBeenCalledTimes(1);

  view.rerender(<KitchenScreen {...commonProps} databaseReady />);
  expect(screen.getByRole("button", { name: "Start whole-pantry stocktake" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: "Start whole-pantry stocktake" }));
  expect(onStartStocktake).toHaveBeenCalledWith();
  fireEvent.press(screen.getByRole("button", { name: "Add purchase" }));
  fireEvent.press(screen.getByRole("button", { name: "Cook from pantry" }));
  fireEvent.press(screen.getByRole("button", { name: "Shopping" }));
  fireEvent.press(screen.getByRole("button", { name: "Statistics" }));
  expect(onAddPurchase).toHaveBeenCalledTimes(1);
  expect(onShowCook).toHaveBeenCalledTimes(1);
  expect(onShowRestock).toHaveBeenCalledTimes(1);
  expect(onShowStatistics).toHaveBeenCalledTimes(1);
});

test("statistics exposes the dedicated household statistics destination", () => {
  const onBack = jest.fn();
  render(
    <StatisticsScreen
      statistics={{
        spending: {
          currency: "EUR",
          purchaseCount: 1,
          confirmedLineCount: 2,
          receiptTotalMinor: 750,
          confirmedLineTotalMinor: 750,
          receiptLineDifferenceMinor: 0,
        },
        foodUse: [],
        waste: [],
        meals: { household: [], members: [] },
      }}
      statisticsLoading={false}
      statisticsError={null}
      currentMemberId={currentMemberId}
      pantry={[]}
      matchingMetrics={null}
      onBack={onBack}
    />,
  );

  expect(screen.getByRole("header", { name: "Statistics" })).toBeTruthy();
  expect(screen.getByText("Recorded statistics")).toBeTruthy();
  expect(screen.getByText("Spending at a glance")).toBeTruthy();
  expect(screen.getByText("Pantry freshness")).toBeTruthy();
  expect(screen.getByLabelText("Pantry freshness. No pantry stock available.")).toBeTruthy();
  expect(screen.getByLabelText(/^Receipt spend\. 7,50/)).toBeTruthy();
  expect(screen.getByLabelText(/^Confirmed line total\. 7,50/)).toBeTruthy();
  expect(screen.queryByText("Purchases")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("household transfer presents export, import resume, and feedback actions", () => {
  const onExport = jest.fn();
  const onImport = jest.fn();
  const onBack = jest.fn();
  const view = render(
    <HouseholdTransferScreen
      memberId="member:legacy"
      busy={false}
      message={null}
      error={null}
      resumeImportAvailable={false}
      onExport={onExport}
      onImport={onImport}
      onBack={onBack}
    />,
  );

  fireEvent.press(screen.getByRole("button", { name: "Export household archive" }));
  fireEvent.press(screen.getByRole("button", { name: "Import household archive" }));
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(screen.getByText(/On Android, the shared storage root cannot be selected/)).toBeTruthy();
  expect(onExport).toHaveBeenCalledTimes(1);
  expect(onImport).toHaveBeenCalledTimes(1);
  expect(onBack).toHaveBeenCalledTimes(1);

  view.rerender(
    <HouseholdTransferScreen
      memberId="member:legacy"
      busy={false}
      message="Imported 2 new records."
      error={null}
      resumeImportAvailable
      onExport={onExport}
      onImport={onImport}
      onBack={onBack}
    />,
  );
  expect(screen.getByRole("button", { name: "Resume import" })).toBeTruthy();
  expect(screen.getByText("Imported 2 new records.")).toBeTruthy();
});

test("cook saves a pantry recipe and renders stock-aware preview evidence", () => {
  const onSaveRecipe = jest.fn();
  const onPreviewRecipe = jest.fn();
  const onCookRecipe = jest.fn();
  const onEatPreparedDish = jest.fn();
  const onClosePreparedDish = jest.fn();
  const onFreezePreparedDish = jest.fn();
  const onViewPreparedDishHistory = jest.fn();
  const onBack = jest.fn();
  render(
    <CookScreen
      pantry={[pantryItem(1)]}
      movements={[]}
      recipes={[{ id: "recipe-1", version: 1, name: "Pantry bowl", servings: 1 }]}
      preparedDishes={[
        {
          preparationId: "preparation-active",
          recipeId: "recipe-1",
          recipeVersion: 1,
          recipeName: "Pantry bowl",
          servings: 2,
          status: "exact",
          outputProductId: "prepared-product-active",
          outputProductName: "Pantry bowl leftovers",
          outputLotId: "prepared-lot-active",
          outputQuantity: 2,
          unit: "piece",
          remaining: 1,
          eaten: 1,
          location: "fridge",
          preparedAt: "2026-11-25T20:00:00.000Z",
          preparedByMemberId: "member-rendered",
          active: true,
          explicitlyClosed: false,
        },
        {
          preparationId: "preparation-partial",
          recipeId: "recipe-1",
          recipeVersion: 1,
          recipeName: "Pantry bowl",
          servings: 1,
          status: "exact",
          outputProductId: "prepared-product-partial",
          outputProductName: "Half serving",
          outputLotId: "prepared-lot-partial",
          outputQuantity: 2,
          unit: "piece",
          remaining: 0.5,
          eaten: 1.5,
          location: "freezer",
          preparedAt: "2026-11-25T20:30:00.000Z",
          preparedByMemberId: "member-rendered",
          active: true,
          explicitlyClosed: false,
        },
        {
          preparationId: "preparation-inactive",
          recipeId: "recipe-old",
          recipeVersion: 1,
          recipeName: "Old soup recipe",
          servings: 1,
          status: "exact",
          outputProductId: "prepared-product-inactive",
          outputProductName: "Old soup",
          outputLotId: "prepared-lot-inactive",
          outputQuantity: 1,
          unit: "piece",
          remaining: 0,
          eaten: 1,
          preparedAt: "2026-11-24T20:00:00.000Z",
          preparedByMemberId: "member-rendered",
          active: false,
          explicitlyClosed: false,
        },
      ]}
      householdMembers={householdMembers}
      currentMemberId={currentMemberId}
      preview={{
        recipe: { id: "recipe-1", version: 1, name: "Pantry bowl" },
        servings: 1,
        availability: {
          status: "incomplete",
          issues: [],
          demands: [
            {
              ingredientPath: ["ingredient-1"],
              productId: "product-1",
              required: { value: 1, unit: "piece" },
              available: { value: 2, unit: "piece" },
              missing: { value: 0, unit: "piece" },
              status: "exact",
              candidateLots: [{
                lotId: "lot-1",
                remaining: { value: 2, unit: "piece", dimension: "count" },
                conversion: { status: "exact", input: { value: 2, unit: "piece" }, output: { value: 2, unit: "piece" }, path: [] },
              }],
              conversionGapLotIds: [],
            },
            {
              ingredientPath: ["ingredient-2"],
              productId: "product-missing",
              required: { value: 2, unit: "piece" },
              available: { value: 1, unit: "piece" },
              missing: { value: 1, unit: "piece" },
              status: "exact",
              candidateLots: [],
              conversionGapLotIds: [],
            },
            {
              ingredientPath: ["ingredient-3"],
              productId: "product-unresolved",
              required: { value: 100, unit: "g" },
              available: { value: 0, unit: "g" },
              missing: null,
              status: "incomplete",
              candidateLots: [],
              conversionGapLotIds: ["lot-unresolved"],
            },
          ],
        },
      }}
      selectedRecipeId="recipe-1"
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={onSaveRecipe}
      onPreviewRecipe={onPreviewRecipe}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={onCookRecipe}
      onEatPreparedDish={onEatPreparedDish}
      onClosePreparedDish={onClosePreparedDish}
      onFreezePreparedDish={onFreezePreparedDish}
      onViewPreparedDishHistory={onViewPreparedDishHistory}
      onBack={onBack}
    />,
  );

  expect(screen.getByText("Enough stock")).toBeTruthy();
  expect(screen.getByText("Pantry bowl leftovers")).toBeTruthy();
  expect(screen.getByText("Prepared 2× · 1× remaining")).toBeTruthy();
  expect(screen.getByText("Stored · fridge")).toBeTruthy();
  expect(screen.getByText("Stored · freezer")).toBeTruthy();
  expect(screen.getByText("Old soup")).toBeTruthy();
  expect(screen.getByText("Eaten · 1×")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", {
    name: "View meal history for Old soup prepared 2026-11-24T20:00:00.000Z",
  }));
  expect(onViewPreparedDishHistory).toHaveBeenCalledWith(
    expect.objectContaining({ preparationId: "preparation-inactive" }),
  );
  const freezeButton = screen.getByRole("button", { name: "Freeze remaining Pantry bowl leftovers" });
  const frozenButton = screen.getByRole("button", { name: "Freeze remaining Half serving" });
  expect(freezeButton).toBeEnabled();
  expect(frozenButton).toBeDisabled();
  expect(screen.getByText("Frozen")).toBeTruthy();
  fireEvent.press(freezeButton);
  expect(onFreezePreparedDish).toHaveBeenCalledWith(
    expect.objectContaining({ preparationId: "preparation-active", location: "fridge" }),
  );
  const onePortionButton = screen.getByRole("button", { name: "Ate one portion of Pantry bowl leftovers" });
  const halfButton = screen.getByRole("button", { name: "Ate half of Pantry bowl leftovers" });
  const eatAllButton = screen.getByRole("button", { name: "Ate all of Pantry bowl leftovers" });
  expect(onePortionButton).toBeEnabled();
  expect(halfButton).toBeDisabled();
  expect(eatAllButton).toBeEnabled();
  expect(screen.getAllByText("Choose Original or Remaining before recording half or a percentage.")).toHaveLength(2);
  fireEvent.press(screen.getByRole("button", {
    name: "Use current remaining amount as portion basis for Pantry bowl leftovers",
  }));
  expect(screen.getByText("Half of current remainder · 0.5×")).toBeTruthy();
  expect(halfButton).toBeEnabled();
  fireEvent.press(halfButton);
  expect(onEatPreparedDish).toHaveBeenLastCalledWith(
    expect.objectContaining({ preparationId: "preparation-active" }),
    0.5,
    {},
  );
  fireEvent.press(screen.getByRole("button", {
    name: "Use original prepared amount as portion basis for Pantry bowl leftovers",
  }));
  expect(screen.getByText("Half of original prepared amount · 1×")).toBeTruthy();
  fireEvent.press(halfButton);
  expect(onEatPreparedDish).toHaveBeenLastCalledWith(
    expect.objectContaining({ preparationId: "preparation-active" }),
    1,
    {},
  );
  const percentageInput = screen.getByLabelText("Eaten percentage for Pantry bowl leftovers");
  const percentageButton = screen.getByRole("button", { name: "Record eaten percentage for Pantry bowl leftovers" });
  fireEvent.changeText(percentageInput, "75");
  expect(screen.getByText("Percentage of original prepared amount exceeds the remaining dish.")).toBeTruthy();
  expect(percentageButton).toBeDisabled();
  fireEvent.changeText(percentageInput, "25");
  expect(screen.getByText("25% of original prepared amount · 0.5×")).toBeTruthy();
  expect(percentageButton).toBeEnabled();
  fireEvent.press(percentageButton);
  expect(onEatPreparedDish).toHaveBeenLastCalledWith(
    expect.objectContaining({ preparationId: "preparation-active" }),
    0.5,
    {},
  );
  fireEvent.press(screen.getByRole("button", {
    name: "Use current remaining amount as portion basis for Pantry bowl leftovers",
  }));
  expect(screen.getByText("25% of current remainder · 0.25×")).toBeTruthy();
  fireEvent.press(percentageButton);
  expect(onEatPreparedDish).toHaveBeenLastCalledWith(
    expect.objectContaining({ preparationId: "preparation-active" }),
    0.25,
    {},
  );
  fireEvent.changeText(percentageInput, "101");
  expect(screen.getByText("Percentage must be 100 or less.")).toBeTruthy();
  expect(percentageButton).toBeDisabled();
  fireEvent.changeText(percentageInput, "25");
  fireEvent.press(onePortionButton);
  expect(onEatPreparedDish).toHaveBeenLastCalledWith(
    expect.objectContaining({ preparationId: "preparation-active" }),
    1,
    {},
  );
  const partialPortionButton = screen.getByRole("button", { name: "Ate one portion of Half serving" });
  const partialHalfButton = screen.getByRole("button", { name: "Ate half of Half serving" });
  const partialEatAllButton = screen.getByRole("button", { name: "Ate all of Half serving" });
  expect(partialPortionButton).toBeDisabled();
  fireEvent.press(screen.getByRole("button", {
    name: "Use original prepared amount as portion basis for Half serving",
  }));
  expect(partialHalfButton).toBeDisabled();
  expect(screen.getByText("Half of original prepared amount exceeds the remaining dish.")).toBeTruthy();
  expect(partialEatAllButton).toBeEnabled();
  fireEvent.press(partialEatAllButton);
  expect(onEatPreparedDish).toHaveBeenLastCalledWith(
    expect.objectContaining({ preparationId: "preparation-partial" }),
    0.5,
    {},
  );
  const eatenInput = screen.getByLabelText("Eaten amount for Pantry bowl leftovers");
  fireEvent.changeText(eatenInput, "1.5");
  expect(screen.getByText("Eaten amount cannot exceed the remaining dish.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Record eaten amount for Pantry bowl leftovers" })).toBeDisabled();
  fireEvent.changeText(eatenInput, "0.5");
  const mealTimeInput = screen.getByLabelText("Eating time for Pantry bowl leftovers");
  fireEvent.changeText(mealTimeInput, "not-a-date");
  expect(screen.getByText("Eating time must be a valid date and time.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Record eaten amount for Pantry bowl leftovers" })).toBeDisabled();
  expect(percentageButton).toBeDisabled();
  expect(onePortionButton).toBeDisabled();
  expect(eatAllButton).toBeDisabled();
  fireEvent.changeText(mealTimeInput, "2026-11-25T21:15:00.000Z");
  fireEvent.press(screen.getByRole("button", { name: "Assign Pantry bowl leftovers meal to Housemate" }));
  fireEvent.press(percentageButton);
  expect(onEatPreparedDish).toHaveBeenLastCalledWith(
    expect.objectContaining({ preparationId: "preparation-active" }),
    0.25,
    { memberId: "member-housemate", eventAt: "2026-11-25T21:15:00.000Z" },
  );
  fireEvent.press(eatAllButton);
  expect(onEatPreparedDish).toHaveBeenLastCalledWith(
    expect.objectContaining({ preparationId: "preparation-active" }),
    1,
    { memberId: "member-housemate", eventAt: "2026-11-25T21:15:00.000Z" },
  );
  fireEvent.press(screen.getByRole("button", { name: "Record eaten amount for Pantry bowl leftovers" }));
  expect(onEatPreparedDish).toHaveBeenLastCalledWith(
    expect.objectContaining({ preparationId: "preparation-active" }),
    0.5,
    { memberId: "member-housemate", eventAt: "2026-11-25T21:15:00.000Z" },
  );
  fireEvent.press(screen.getByRole("button", { name: "Close Pantry bowl leftovers and discard remainder" }));
  expect(onClosePreparedDish).toHaveBeenCalledWith(expect.objectContaining({ preparationId: "preparation-active" }));
  expect(screen.getByText("Missing 1×")).toBeTruthy();
  expect(screen.getByText("Missing amount unresolved")).toBeTruthy();
  expect(screen.getByText("Conversion evidence missing for 1 lot.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Previewing Pantry bowl" }));
  expect(onPreviewRecipe).toHaveBeenCalledWith({ id: "recipe-1", version: 1, name: "Pantry bowl", servings: 1 });
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    name: "Pantry recipe",
    servings: 1,
    ingredients: [{ productId: "product-1", quantity: 1, unit: "piece" }],
  });
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("cook shows attributed history for partly eaten active dishes without closing them", () => {
  const dish: PreparedDishSummary = {
    preparationId: "active-meal-history",
    recipeId: "recipe-soup",
    recipeVersion: 1,
    recipeName: "Soup",
    servings: 3,
    status: "exact",
    outputProductId: "soup-product",
    outputProductName: "Family soup",
    outputLotId: "soup-lot",
    outputQuantity: 3,
    unit: "piece",
    remaining: 2,
    eaten: 1,
    preparedAt: "2026-12-11T12:00:00.000Z",
    preparedByMemberId: "member-cook",
    active: true,
    explicitlyClosed: false,
  };
  const detail: PreparedDishDetail = {
    ...dish,
    meals: [{
      mealId: "meal-active",
      quantity: 1,
      unit: "piece",
      eatenAt: "2026-12-11T13:00:00.000Z",
      memberId: "member-other",
      recordedByMemberId: "member-cook",
      reversed: false,
    }],
    closures: [],
  };
  const onViewPreparedDishHistory = jest.fn();
  const makeScreen = (history?: {
    preparationId: string;
    detail: PreparedDishDetail | null;
    loading: boolean;
    error: string | null;
  }) => (
    <CookScreen
      pantry={[]}
      movements={[]}
      recipes={[]}
      preparedDishes={[dish]}
      preparedDishHistory={history}
      householdMembers={[
        { memberId: "member-cook", displayName: "Cook" },
        { memberId: "member-other", displayName: "Housemate" },
      ]}
      currentMemberId="member-cook"
      preview={null}
      selectedRecipeId={null}
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={jest.fn()}
      onPreviewRecipe={jest.fn()}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={jest.fn()}
      onEatPreparedDish={jest.fn()}
      onClosePreparedDish={jest.fn()}
      onFreezePreparedDish={jest.fn()}
      onViewPreparedDishHistory={onViewPreparedDishHistory}
      onBack={jest.fn()}
    />
  );

  const view = render(makeScreen());
  expect(screen.getByText("Previously eaten · 1×")).toBeTruthy();
  expect(screen.getByText("Prepared 3× · 2× remaining")).toBeTruthy();
  const name = "meal history for Family soup prepared 2026-12-11T12:00:00.000Z";
  fireEvent.press(screen.getByRole("button", { name: `View ${name}` }));
  expect(onViewPreparedDishHistory).toHaveBeenLastCalledWith(dish);

  view.rerender(makeScreen({ preparationId: dish.preparationId, detail: null, loading: true, error: null }));
  expect(screen.getByText("Loading meal history…")).toBeTruthy();
  view.rerender(makeScreen({ preparationId: dish.preparationId, detail, loading: false, error: null }));
  expect(screen.getByText(/Housemate.*recorded by Cook/)).toBeTruthy();
  view.rerender(makeScreen({
    preparationId: dish.preparationId, loading: false, error: null,
    detail: { ...detail, formerMembers: [{ memberId: "member-other", displayName: "Sam" }] },
  }));
  expect(screen.getByText(/Sam \(former member\).*recorded by Cook/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Ate all of Family soup" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: `Hide ${name}` }));
  expect(onViewPreparedDishHistory).toHaveBeenLastCalledWith(dish);

  view.rerender(makeScreen({ preparationId: dish.preparationId, detail: null, loading: false, error: "Offline" }));
  expect(screen.getByText(/Could not load meal history.*Offline/)).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: `Retry ${name}` }));
  expect(onViewPreparedDishHistory).toHaveBeenCalledTimes(3);
});

test("cook finds active prepared dishes by name, recipe, and storage without changing stock", () => {
  const dish: PreparedDishSummary = {
    preparationId: "dish-new", recipeId: "recipe-new", recipeVersion: 1,
    recipeName: "Weeknight dinner", servings: 2, status: "exact",
    outputProductId: "product-pasta", outputProductName: "Pasta bake",
    outputLotId: "lot-pasta", outputQuantity: 3, unit: "piece", remaining: 2,
    eaten: 1, location: "freezer", preparedAt: "2026-12-10T12:00:00.000Z",
    preparedByMemberId: "member-a", active: true, explicitlyClosed: false,
  };
  const oldest: PreparedDishSummary = {
    ...dish, preparationId: "dish-old", outputProductId: "product-soup",
    outputProductName: "Soup leftovers", outputLotId: "lot-soup",
    recipeName: "Lunch", location: "fridge", preparedAt: "2026-12-08T12:00:00.000Z",
  };
  const unassigned: PreparedDishSummary = {
    ...dish, preparationId: "dish-unknown", outputProductId: "product-curry",
    outputProductName: "Curry", outputLotId: "lot-curry",
    recipeName: "Lunch", location: undefined, preparedAt: "2026-12-09T12:00:00.000Z",
  };
  const onEatPreparedDish = jest.fn();
  const onFreezePreparedDish = jest.fn();
  const onClosePreparedDish = jest.fn();
  const baseProps: Parameters<typeof CookScreen>[0] = {
    pantry: [], movements: [], recipes: [], preparedDishes: [dish, oldest, unassigned],
    preview: null, selectedRecipeId: null, busy: false, message: null, error: null,
    onSaveRecipe: jest.fn(), onPreviewRecipe: jest.fn(), onAddMissingToShopping: jest.fn(),
    onCookRecipe: jest.fn(), onEatPreparedDish, onClosePreparedDish, onFreezePreparedDish,
    onBack: jest.fn(),
  };
  render(<CookScreen {...baseProps} />);

  expect(screen.getByText("Showing 3 of 3 active dishes")).toBeTruthy();
  expect(screen.getAllByText(/^(Pasta bake|Soup leftovers|Curry)$/).map((text) => text.props.children))
    .toEqual(["Pasta bake", "Soup leftovers", "Curry"]);
  fireEvent.press(screen.getByRole("button", { name: "Sort active dishes by oldest preparation first" }));
  expect(screen.getAllByText(/^(Pasta bake|Soup leftovers|Curry)$/).map((text) => text.props.children))
    .toEqual(["Soup leftovers", "Curry", "Pasta bake"]);

  fireEvent.changeText(screen.getByLabelText("Search active dishes"), "WEEKnight");
  expect(screen.getByText("Pasta bake")).toBeTruthy();
  expect(screen.queryByText("Soup leftovers")).toBeNull();
  expect(screen.getByText("Showing 1 of 3 active dishes")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Show active dishes stored in fridge" }));
  expect(screen.getByText("No active dishes match these filters.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Ate all of Pasta bake" })).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Clear active dish filters" }));
  expect(screen.getByLabelText("Search active dishes").props.value).toBe("");
  expect(screen.getByText("Showing 3 of 3 active dishes")).toBeTruthy();
  expect(screen.getAllByText(/^(Pasta bake|Soup leftovers|Curry)$/).map((text) => text.props.children))
    .toEqual(["Pasta bake", "Soup leftovers", "Curry"]);
  fireEvent.press(screen.getByRole("button", { name: "Show active dishes with unassigned storage" }));
  expect(screen.getByText("Curry")).toBeTruthy();
  expect(screen.queryByText("Pasta bake")).toBeNull();
  expect(screen.getByText("Showing 1 of 3 active dishes")).toBeTruthy();

  expect(onEatPreparedDish).not.toHaveBeenCalled();
  expect(onFreezePreparedDish).not.toHaveBeenCalled();
  expect(onClosePreparedDish).not.toHaveBeenCalled();
});

test("cook active dish filters reflect refreshed dishes without retaining a stale list", () => {
  const dish: PreparedDishSummary = {
    preparationId: "dish-active", recipeId: "recipe-1", recipeVersion: 1,
    recipeName: "Lunch", servings: 1, status: "exact",
    outputProductId: "product-1", outputProductName: "Rice bowl",
    outputLotId: "lot-active", outputQuantity: 2, unit: "piece", remaining: 1,
    eaten: 1, location: "fridge", preparedAt: "2026-12-08T12:00:00.000Z",
    preparedByMemberId: "member-a", active: true, explicitlyClosed: false,
  };
  const props: Parameters<typeof CookScreen>[0] = {
    pantry: [], movements: [], recipes: [], preparedDishes: [dish],
    preview: null, selectedRecipeId: null, busy: false, message: null, error: null,
    onSaveRecipe: jest.fn(), onPreviewRecipe: jest.fn(), onAddMissingToShopping: jest.fn(),
    onCookRecipe: jest.fn(), onEatPreparedDish: jest.fn(), onClosePreparedDish: jest.fn(),
    onFreezePreparedDish: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<CookScreen {...props} />);
  fireEvent.changeText(screen.getByLabelText("Search active dishes"), "rice");
  expect(screen.getByText("Rice bowl")).toBeTruthy();

  view.rerender(<CookScreen {...props} preparedDishes={[{ ...dish, active: false, remaining: 0 }]} />);
  expect(screen.getByText("No active prepared dishes.")).toBeTruthy();
  expect(screen.getByText("Rice bowl")).toBeTruthy(); // Still visible in completed history.
  expect(screen.queryByRole("button", { name: "Ate all of Rice bowl" })).toBeNull();
  expect(screen.queryByLabelText("Search active dishes")).toBeNull();
  view.rerender(<CookScreen {...props} preparedDishes={[{ ...dish, outputProductName: "Vegetable rice" }]} />);
  expect(screen.getByText("Vegetable rice")).toBeTruthy();
});

test("cook relocates only the matching prepared output lot and reflects pantry location refresh", () => {
  const dish: PreparedDishSummary = {
    preparationId: "dish-rice", recipeId: "recipe-rice", recipeVersion: 1,
    recipeName: "Lunch", servings: 2, status: "exact",
    outputProductId: "product-rice", outputProductName: "Rice bowl",
    outputLotId: "lot-rice", outputQuantity: 3, unit: "piece", remaining: 2,
    eaten: 1, location: "fridge", preparedAt: "2026-12-10T12:00:00.000Z",
    preparedByMemberId: "member-a", active: true, explicitlyClosed: false,
  };
  const otherDish: PreparedDishSummary = {
    ...dish, preparationId: "dish-other", outputProductName: "Rice bowl",
    outputLotId: "lot-other", preparedAt: "2026-12-09T12:00:00.000Z",
    location: "freezer",
  };
  const riceLot = { ...pantryItem(1), lotId: "lot-rice", productId: "product-rice", location: "fridge" };
  const otherLot = { ...pantryItem(2), lotId: "lot-other", productId: "product-rice", location: "freezer" };
  const onRelocatePreparedDishLot = jest.fn();
  const onEatPreparedDish = jest.fn();
  const onFreezePreparedDish = jest.fn();
  const props: Parameters<typeof CookScreen>[0] = {
    pantry: [otherLot, riceLot], movements: [], recipes: [], preparedDishes: [dish, otherDish],
    preview: null, selectedRecipeId: null, busy: false, message: null, error: null,
    onSaveRecipe: jest.fn(), onPreviewRecipe: jest.fn(), onAddMissingToShopping: jest.fn(),
    onCookRecipe: jest.fn(), onEatPreparedDish, onClosePreparedDish: jest.fn(),
    onFreezePreparedDish, onRelocatePreparedDishLot, onBack: jest.fn(),
  };
  const view = render(<CookScreen {...props} />);
  const moveInput = () => screen.getByLabelText(
    "Move remaining Rice bowl prepared 2026-12-10T12:00:00.000Z to location",
  );
  const moveButton = () => screen.getByRole("button", {
    name: "Move remaining Rice bowl prepared 2026-12-10T12:00:00.000Z to selected location",
  });

  expect(moveButton()).toBeDisabled();
  fireEvent.changeText(moveInput(), "  pantry  ");
  fireEvent.press(moveButton());
  expect(onRelocatePreparedDishLot).toHaveBeenCalledTimes(1);
  expect(onRelocatePreparedDishLot).toHaveBeenCalledWith(riceLot, "pantry");
  expect(onEatPreparedDish).not.toHaveBeenCalled();
  expect(onFreezePreparedDish).not.toHaveBeenCalled();

  view.rerender(<CookScreen {...props} pantry={[otherLot, { ...riceLot, location: "pantry" }]} />);
  expect(screen.getByText("Stored · pantry")).toBeTruthy();
  expect(moveButton()).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Show active dishes stored in pantry" }));
  expect(screen.getByText("Showing 1 of 2 active dishes")).toBeTruthy();
  fireEvent.changeText(moveInput(), "");
  fireEvent.press(moveButton());
  expect(onRelocatePreparedDishLot).toHaveBeenLastCalledWith(
    { ...riceLot, location: "pantry" }, null,
  );

  view.rerender(<CookScreen {...props} pantry={[otherLot, { ...riceLot, location: undefined }]} />);
  expect(screen.getByText("Showing 0 of 2 active dishes")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Clear active dish filters" }));
  expect(screen.getByText("Stored · unspecified")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Show active dishes with unassigned storage" })).toBeTruthy();
  expect(moveButton()).toBeDisabled();
  view.rerender(<CookScreen {...props} pantry={[otherLot]} />);
  expect(screen.queryByLabelText("Move remaining Rice bowl prepared 2026-12-10T12:00:00.000Z to location")).toBeNull();
  expect(onRelocatePreparedDishLot).toHaveBeenCalledTimes(2);
});

test("cook completed-history search has accessible submit, clear, and distinct empty states", () => {
  const onSearchCompletedDishes = jest.fn();
  const props: Parameters<typeof CookScreen>[0] = {
    pantry: [], movements: [], recipes: [], preparedDishes: [],
    preview: null, selectedRecipeId: null, busy: false, message: null, error: null,
    onSaveRecipe: jest.fn(), onPreviewRecipe: jest.fn(), onAddMissingToShopping: jest.fn(),
    onCookRecipe: jest.fn(), onEatPreparedDish: jest.fn(), onClosePreparedDish: jest.fn(),
    onFreezePreparedDish: jest.fn(), onBack: jest.fn(), onSearchCompletedDishes,
  };
  const view = render(<CookScreen {...props} />);
  expect(screen.getByText("No completed dishes yet.")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Search completed dishes"), "pasta");
  fireEvent.press(screen.getByRole("button", { name: "Search dishes" }));
  expect(onSearchCompletedDishes).toHaveBeenLastCalledWith("pasta");

  view.rerender(<CookScreen {...props} completedDishesSearch="pasta" />);
  expect(screen.getByText("No matching completed dishes.")).toBeTruthy();
  expect(screen.getByText("Showing matches for pasta")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Clear search" }));
  expect(onSearchCompletedDishes).toHaveBeenLastCalledWith("");
  expect(screen.getByLabelText("Search completed dishes").props.value).toBe("");
});

test("cook shows paged completed dishes and their attributed meal, discard, and reversal records", () => {
  const dishes: PreparedDishSummary[] = Array.from({ length: 7 }, (_, index) => ({
    preparationId: `done-${index + 1}`,
    recipeId: "recipe-history",
    recipeVersion: 1,
    recipeName: "Leftovers",
    servings: 2,
    status: "exact",
    outputProductId: `prepared-product-${index + 1}`,
    outputProductName: `Finished dish ${index + 1}`,
    outputLotId: `lot-${index + 1}`,
    outputQuantity: 2,
    unit: "piece",
    remaining: 0,
    eaten: 1,
    preparedAt: "2026-12-10T12:00:00.000Z",
    preparedByMemberId: "member-rendered",
    active: false,
    explicitlyClosed: true,
  }));
  const onViewPreparedDishHistory = jest.fn();
  const detail: PreparedDishDetail = {
    ...dishes[0]!,
    meals: [
      {
        mealId: "meal-one", quantity: 1, unit: "piece", eatenAt: "2026-12-10T13:00:00.000Z",
        memberId: "member-housemate", recordedByMemberId: "member-rendered", reversed: false,
      },
      {
        mealId: "meal-reversed", quantity: 0.5, unit: "piece", eatenAt: "2026-12-10T14:00:00.000Z",
        memberId: "member-rendered", recordedByMemberId: "member-rendered", reversed: true,
      },
    ],
    closures: [
      {
        closureId: "closure-one", discardedQuantity: 1, unit: "piece",
        closedAt: "2026-12-10T15:00:00.000Z", closedByMemberId: "member-rendered", reversed: false,
      },
    ],
  };
  const makeScreen = (history?: {
    preparationId: string;
    detail: PreparedDishDetail | null;
    loading: boolean;
    error: string | null;
  }) => (
    <CookScreen
      pantry={[]}
      movements={[]}
      recipes={[]}
      preparedDishes={dishes}
      preparedDishHistory={history}
      householdMembers={[
        { memberId: "member-rendered", displayName: "Home cook" },
        { memberId: "member-housemate", displayName: "Housemate" },
      ]}
      currentMemberId="member-rendered"
      preview={null}
      selectedRecipeId={null}
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={jest.fn()}
      onPreviewRecipe={jest.fn()}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={jest.fn()}
      onEatPreparedDish={jest.fn()}
      onClosePreparedDish={jest.fn()}
      onFreezePreparedDish={jest.fn()}
      onViewPreparedDishHistory={onViewPreparedDishHistory}
      onBack={jest.fn()}
    />
  );

  const view = render(makeScreen());
  expect(screen.getByText("Finished dish 1")).toBeTruthy();
  expect(screen.queryByText("Finished dish 6")).toBeNull();
  expect(screen.getAllByText("Closed with remainder discarded")).toHaveLength(5);
  fireEvent.press(screen.getByRole("button", {
    name: "View meal history for Finished dish 1 prepared 2026-12-10T12:00:00.000Z",
  }));
  expect(onViewPreparedDishHistory).toHaveBeenLastCalledWith(dishes[0]);

  view.rerender(makeScreen({ preparationId: "done-1", detail: null, loading: true, error: null }));
  expect(screen.getByText("Loading meal history…")).toBeTruthy();
  view.rerender(makeScreen({ preparationId: "done-1", detail, loading: false, error: null }));
  expect(screen.getByText(/Housemate.*recorded by Home cook/)).toBeTruthy();
  expect(screen.getByText(/reversed/)).toBeTruthy();
  expect(screen.getByText(/Discarded 1×/)).toBeTruthy();
  fireEvent.press(screen.getByRole("button", {
    name: "Hide meal history for Finished dish 1 prepared 2026-12-10T12:00:00.000Z",
  }));
  expect(onViewPreparedDishHistory).toHaveBeenLastCalledWith(dishes[0]);

  view.rerender(makeScreen({ preparationId: "done-1", detail: null, loading: false, error: "Offline" }));
  expect(screen.getByRole("alert").props.children).toBeTruthy();
  expect(screen.getByText(/Could not load meal history.*Offline/)).toBeTruthy();
  fireEvent.press(screen.getByRole("button", {
    name: "Retry meal history for Finished dish 1 prepared 2026-12-10T12:00:00.000Z",
  }));
  expect(onViewPreparedDishHistory).toHaveBeenLastCalledWith(dishes[0]);
  fireEvent.press(screen.getByRole("button", { name: "Show more completed dishes" }));
  expect(screen.getByText("Finished dish 6")).toBeTruthy();
  expect(screen.getByText("Finished dish 7")).toBeTruthy();
});

test("cook ranks stock-aware saved recipe suggestions and previews a selection", () => {
  const onPreviewRecipe = jest.fn();
  const cookable = recipeSuggestionPreview("recipe-ready", "Ready bowl", 0);
  const smallGap = recipeSuggestionPreview("recipe-small-gap", "Small gap", 0.5);
  const largeGap = recipeSuggestionPreview("recipe-large-gap", "Large gap", 1);
  const unresolved = recipeSuggestionPreview("recipe-unresolved", "Unresolved bowl", null);
  const suggestions = [largeGap, unresolved, cookable, smallGap];

  expect(rankRecipeSuggestions(suggestions).map((preview) => preview.recipe.id)).toEqual([
    "recipe-ready",
    "recipe-unresolved",
    "recipe-small-gap",
    "recipe-large-gap",
  ]);

  render(
    <CookScreen
      pantry={[pantryItem(1)]}
      movements={[]}
      recipes={suggestions.map((suggestion) => ({
        ...suggestion.recipe,
        servings: suggestion.servings,
      }))}
      recipeSuggestions={suggestions}
      preparedDishes={[]}
      preview={null}
      selectedRecipeId={null}
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={jest.fn()}
      onPreviewRecipe={onPreviewRecipe}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={jest.fn()}
      onEatPreparedDish={jest.fn()}
      onClosePreparedDish={jest.fn()}
      onFreezePreparedDish={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText("Enough stock")).toBeTruthy();
  expect(screen.getByText("Missing 0.5× Pantry item 1")).toBeTruthy();
  expect(screen.getByText("Missing 1× Pantry item 1")).toBeTruthy();
  expect(screen.getByText("Needs recipe or stock conversion evidence")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Preview Small gap" }));
  expect(onPreviewRecipe).toHaveBeenCalledWith({
    id: "recipe-small-gap",
    version: 1,
    name: "Small gap",
    servings: 1,
  });
});

test("Kitchen review targets the selected lot, cancels cleanly and refreshes without cooking", () => {
  const preview = recipeSuggestionPreview("meal", "Dinner", 0);
  const first = { ...pantryItem(1), location: "Fridge" };
  const second = { ...first, lotId: "other", location: "Door" };
  const demand = preview.availability.demands[0]!;
  demand.candidateLots.push({ ...demand.candidateLots[0]!, lotId: second.lotId, checkDate: true });
  const lotReview = { onApplyCorrection: jest.fn(), onAssessFreshness: jest.fn() };
  const onRefreshCook = jest.fn();
  const onCookRecipe = jest.fn();
  const props = {
    pantry: [first, second], movements: [], recipes: [], preparedDishes: [], preview,
    selectedRecipeId: "meal", busy: false, message: null, error: null, lotReview, onRefreshCook,
    onSaveRecipe: jest.fn(), onPreviewRecipe: jest.fn(), onAddMissingToShopping: jest.fn(),
    onCookRecipe, onEatPreparedDish: jest.fn(), onClosePreparedDish: jest.fn(),
    onFreezePreparedDish: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<CookScreen {...props} />);
  const button = (name: RegExp) => screen.getByRole("button", { name });
  const check = () => button(/Check Pantry item 1 in Kitchen · Door/);
  fireEvent.changeText(screen.getByLabelText("Recipe name"), "Unfinished stew");
  fireEvent.press(check());
  fireEvent.changeText(screen.getByLabelText("Actual remaining quantity for Pantry item 1"), "0");
  fireEvent.press(button(/Cancel and return/));
  expect(lotReview.onApplyCorrection).not.toHaveBeenCalled();
  expect(onRefreshCook).not.toHaveBeenCalled();
  fireEvent.press(check());
  const set = button(/Set actual remaining/);
  expect(set).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("Actual remaining quantity for Pantry item 1"), "0");
  fireEvent.press(set);
  expect(lotReview.onApplyCorrection).toHaveBeenCalledWith(second, 0);
  view.rerender(<CookScreen {...props} pantry={[first]} />);
  fireEvent.press(button(/Return and refresh/));
  expect(onRefreshCook).toHaveBeenCalledTimes(1);
  expect(onCookRecipe).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Recipe name").props.value).toBe("Unfinished stew");
  view.rerender(<CookScreen {...props} pantryPending />);
  expect(check()).toBeDisabled();
  expect(screen.getByText("Resolve queued changes in Kitchen")).toBeTruthy();
  fireEvent.press(button(/Review queued changes in Kitchen/));
  expect(props.onBack).toHaveBeenCalledTimes(1);
});

test("Cook prioritizes only drawn use-soon lots and falls back when a spare lot is selected", () => {
  const ordinary = recipeSuggestionPreview("a", "Apple", 0);
  const preferred = recipeSuggestionPreview("z", "Zucchini", 0);
  const needed = preferred.availability.demands[0]!;
  needed.productId = "product-2";
  const first = needed.candidateLots[0]!;
  first.lotId = "lot-2";
  first.useSoon = true;
  needed.candidateLots.push({ ...first, lotId: "spare", useSoon: false });
  const marked = { ...pantryItem(2), remaining: 2, freshnessAssessment: {
    assessment: "use_soon" as const, assessedAt: "2026-01-01T10:00:00Z",
  } };
  const previews = [ordinary, preferred];
  const clear = jest.fn();
  const view = (focusLotId?: string) => <CookScreen
    pantry={[pantryItem(1), marked, { ...marked, lotId: "spare", freshnessAssessment: undefined }]}
    movements={[]} recipes={previews.map(item => ({ ...item.recipe, servings: 1 }))}
    recipeSuggestions={previews} focusLotId={focusLotId} onClearFocus={clear}
    preparedDishes={[]} preview={null} selectedRecipeId={null} busy={false} message={null} error={null}
    onSaveRecipe={jest.fn()} onPreviewRecipe={jest.fn()} onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()} onEatPreparedDish={jest.fn()} onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()} onBack={jest.fn()}
  />;
  const mounted = render(view());
  expect(screen.getAllByRole("button", { name: /^Preview / })[0]).toBe(
    screen.getByRole("button", { name: "Preview Zucchini" }));
  expect(screen.getByText("Uses Pantry item 2 marked use soon")).toBeTruthy();
  mounted.rerender(view("lot-2"));
  expect(screen.queryByRole("button", { name: "Preview Apple" })).toBeNull();
  mounted.rerender(view("spare"));
  expect(screen.getByText(/No proposed draw for Pantry item 2.*alternative only/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Preview Apple" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Show all recipes" }));
  expect(clear).toHaveBeenCalledTimes(1);
});

test("cook searches saved recipes across suggested and fallback previews", () => {
  const ready = recipeSuggestionPreview("ready", "Ready bowl", 0);
  const gap = recipeSuggestionPreview("gap", "Small gap", 1);
  const onPreviewRecipe = jest.fn();
  render(<CookScreen
    pantry={[pantryItem(1)]}
    movements={[]}
    recipes={[
      { id: "ready", version: 1, name: "Ready bowl", servings: 1 },
      { id: "gap", version: 1, name: "Small gap", servings: 1 },
      { id: "soup", version: 2, name: "Tomato soup", servings: 3 },
    ]}
    recipeSuggestions={[gap, ready]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={jest.fn()}
    onLoadRecipeForEdit={jest.fn()}
    onPreviewRecipe={onPreviewRecipe}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);

  const search = screen.getByLabelText("Search saved recipes");
  fireEvent.changeText(search, " READY ");
  expect(screen.getByRole("button", { name: "Edit recipe Ready bowl" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Preview Ready bowl" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Edit recipe Small gap" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Preview Small gap" })).toBeNull();

  fireEvent.changeText(search, "SOUP");
  fireEvent.press(screen.getByRole("button", { name: "Preview Tomato soup" }));
  expect(onPreviewRecipe).toHaveBeenCalledWith({ id: "soup", version: 2, name: "Tomato soup", servings: 3 });
  expect(screen.queryByRole("button", { name: "Preview Ready bowl" })).toBeNull();

  fireEvent.changeText(search, "unmatched");
  expect(screen.getByText("No saved recipes match this search.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Edit recipe Tomato soup" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Clear recipe search" }));
  expect(search.props.value).toBe("");
  expect(screen.getByRole("button", { name: "Preview Small gap" })).toBeTruthy();
});

test("cook adds missing requirements to Shopping only from the current preview", () => {
  const preview = recipeSuggestionPreview("recipe-shopping", "Shopping bowl", 1);
  const scaledPreview = {
    ...preview,
    servings: 2,
    availability: {
      ...preview.availability,
      demands: [{
        ...preview.availability.demands[0],
        required: { value: 4, unit: "piece" as const },
        available: { value: 2, unit: "piece" as const },
        missing: { value: 2, unit: "piece" as const },
      }],
    },
  };
  const onPreviewRecipe = jest.fn();
  const onAddMissingToShopping = jest.fn();
  const props = {
    pantry: [pantryItem(1)],
    movements: [],
    recipes: [{ id: "recipe-shopping", version: 1, name: "Shopping bowl", servings: 1 }],
    preparedDishes: [],
    selectedRecipeId: "recipe-shopping",
    busy: false,
    message: null,
    error: null,
    onSaveRecipe: jest.fn(),
    onPreviewRecipe,
    onAddMissingToShopping,
    onCookRecipe: jest.fn(),
    onEatPreparedDish: jest.fn(),
    onClosePreparedDish: jest.fn(),
    onFreezePreparedDish: jest.fn(),
    onBack: jest.fn(),
  };
  const view = render(<CookScreen {...props} preview={preview} />);

  const addButton = screen.getByRole("button", { name: "Add missing to Shopping" });
  expect(addButton).toBeEnabled();
  fireEvent.press(addButton);
  expect(onAddMissingToShopping).toHaveBeenCalledWith(preview);

  fireEvent.changeText(screen.getByLabelText("Servings to cook"), "2");
  expect(addButton).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Update preview for servings" }));
  expect(onPreviewRecipe).toHaveBeenCalledWith(
    { id: "recipe-shopping", version: 1, name: "Shopping bowl", servings: 2 },
    [],
  );

  view.rerender(<CookScreen {...props} preview={scaledPreview} />);
  const scaledAddButton = screen.getByRole("button", { name: "Add missing to Shopping" });
  expect(scaledAddButton).toBeEnabled();
  fireEvent.press(scaledAddButton);
  expect(onAddMissingToShopping).toHaveBeenLastCalledWith(scaledPreview);
});

test("cook saves multiple pantry ingredients in one recipe draft", () => {
  const onSaveRecipe = jest.fn();
  render(
    <CookScreen
      pantry={[
        pantryItem(1),
        { ...pantryItem(2), displayName: "Beans" },
      ]}
      movements={[]}
      recipes={[]}
      preparedDishes={[]}
      preview={null}
      selectedRecipeId={null}
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={onSaveRecipe}
      onPreviewRecipe={jest.fn()}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={jest.fn()}
      onEatPreparedDish={jest.fn()}
      onClosePreparedDish={jest.fn()}
      onFreezePreparedDish={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  fireEvent.changeText(screen.getByLabelText("Recipe ingredient 1 amount"), "2");
  fireEvent.press(screen.getByRole("button", { name: "Add recipe ingredient" }));
  fireEvent.press(screen.getByRole("button", { name: "Use Beans as recipe ingredient 2" }));
  fireEvent.changeText(screen.getByLabelText("Recipe ingredient 2 amount"), "0.5");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));

  expect(onSaveRecipe).toHaveBeenCalledWith({
    name: "Pantry recipe",
    servings: 1,
    ingredients: [
      { productId: "product-1", quantity: 2, unit: "piece" },
      { productId: "product-2", quantity: 0.5, unit: "piece" },
    ],
  });
});

test("cook saves user-authored substitutions with pantry recipe ingredients", () => {
  const onSaveRecipe = jest.fn();
  render(
    <CookScreen
      pantry={[
        pantryItem(1),
        { ...pantryItem(2), displayName: "Beans" },
      ]}
      movements={[]}
      recipes={[]}
      preparedDishes={[]}
      preview={null}
      selectedRecipeId={null}
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={onSaveRecipe}
      onPreviewRecipe={jest.fn()}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={jest.fn()}
      onEatPreparedDish={jest.fn()}
      onClosePreparedDish={jest.fn()}
      onFreezePreparedDish={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  fireEvent.press(screen.getByRole("button", { name: "Add substitution for recipe ingredient 1" }));
  fireEvent.changeText(screen.getByLabelText("Recipe ingredient 1 substitution 1 amount"), "0.75");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));

  expect(onSaveRecipe).toHaveBeenCalledWith({
    name: "Pantry recipe",
    servings: 1,
    ingredients: [{
      productId: "product-1",
      quantity: 1,
      unit: "piece",
      substitutions: [{
        productId: "product-2",
        quantity: 0.75,
        unit: "piece",
      }],
    }],
  });
});

test("cook loads a specific saved recipe version for editing without losing units or substitution evidence", async () => {
  const onSaveRecipe = jest.fn(async () => true);
  const onLoadRecipeForEdit = jest.fn(async () => ({
    id: "recipe-soup",
    version: 3,
    name: "Saved soup",
    servings: 4,
    ingredients: [{
      id: "original-ingredient",
      kind: "product" as const,
      productId: "product-1",
      quantity: { value: 0.5, unit: "kg" as const },
      substitutions: [{
        id: "original-substitution",
        productId: "product-2",
        quantity: { value: 125, unit: "g" as const },
        status: "exact" as const,
        provenance: { kind: "recipe_author" as const },
      }],
    }],
  }));
  render(<CookScreen
    pantry={[pantryItem(1), pantryItem(2)]}
    movements={[]}
    recipes={[{ id: "recipe-soup", version: 3, name: "Saved soup", servings: 4 }]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={onSaveRecipe}
    onLoadRecipeForEdit={onLoadRecipeForEdit}
    onPreviewRecipe={jest.fn()}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);

  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Edit recipe Saved soup" })));
  expect(onLoadRecipeForEdit).toHaveBeenCalledWith({ id: "recipe-soup", version: 3, name: "Saved soup", servings: 4 });
  expect(screen.getByLabelText("Recipe name").props.value).toBe("Saved soup");
  expect(screen.getByLabelText("Recipe servings").props.value).toBe("4");
  expect(screen.getByLabelText("Recipe ingredient 1 amount").props.value).toBe("0.5");
  expect(screen.getByText("kg")).toBeTruthy();
  expect(screen.getByText("g")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Recipe name"), "Renamed soup");
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" })));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    editing: { id: "recipe-soup", version: 3 },
    name: "Renamed soup",
    servings: 4,
    ingredients: [{
      id: "original-ingredient",
      productId: "product-1",
      quantity: 0.5,
      unit: "kg",
      substitutions: [{
        id: "original-substitution",
        productId: "product-2",
        quantity: 125,
        unit: "g",
        status: "exact",
        provenance: { kind: "recipe_author" },
      }],
    }],
  });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel recipe editing" })).toBeNull());
});

test("cook cancels pending edits and preserves nested recipe ingredients", async () => {
  let resolveLoad!: (recipe: RecipeDefinition) => void;
  const onLoadRecipeForEdit = jest.fn(() => new Promise<RecipeDefinition>((resolve) => { resolveLoad = resolve; }));
  const props: Parameters<typeof CookScreen>[0] = {
    pantry: [pantryItem(1)], movements: [],
    recipes: [{ id: "recipe-a", version: 2, name: "Saved dinner", servings: 2 }],
    preparedDishes: [], preview: null, selectedRecipeId: null,
    busy: false, message: null, error: null,
    onSaveRecipe: jest.fn(), onLoadRecipeForEdit,
    onPreviewRecipe: jest.fn(), onAddMissingToShopping: jest.fn(), onCookRecipe: jest.fn(),
    onEatPreparedDish: jest.fn(), onClosePreparedDish: jest.fn(), onFreezePreparedDish: jest.fn(),
    onBack: jest.fn(),
  };
  render(<CookScreen {...props} />);
  fireEvent.press(screen.getByRole("button", { name: "Edit recipe Saved dinner" }));
  expect(screen.getByRole("button", { name: "Save recipe and preview" })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Cancel recipe editing" }));
  await act(async () => resolveLoad({
    id: "recipe-a", version: 2, name: "Late reply", servings: 2,
    ingredients: [{ id: "one", kind: "product", productId: "product-1", quantity: { value: 1, unit: "piece" } }],
  }));
  expect(screen.getByLabelText("Recipe name").props.value).toBe("Pantry recipe");
  fireEvent.press(screen.getByRole("button", { name: "Edit recipe Saved dinner" }));
  await act(async () => resolveLoad({
    id: "recipe-a", version: 2, name: "Nested", servings: 2,
    ingredients: [{ id: "nested", kind: "recipe", recipeId: "other", recipeVersion: 1, servings: 1 }],
  }));
  expect(screen.getByText("Selected · other · pinned version 1")).toBeTruthy();
  expect(screen.getByLabelText("Recipe ingredient 1 saved recipe version").props.value).toBe("1");
  expect(screen.getByLabelText("Recipe ingredient 1 saved recipe servings").props.value).toBe("1");
  fireEvent.changeText(screen.getByLabelText("Recipe ingredient 1 saved recipe version"), "0");
  expect(screen.getByRole("button", { name: "Save recipe and preview" })).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("Recipe ingredient 1 saved recipe version"), "1");
  fireEvent.changeText(screen.getByLabelText("Recipe ingredient 1 saved recipe servings"), "1.5");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  expect(props.onSaveRecipe).toHaveBeenCalledWith({
    editing: { id: "recipe-a", version: 2 }, name: "Nested", servings: 2,
    ingredients: [{ id: "nested", kind: "recipe", recipeId: "other", recipeVersion: 1, servings: 1.5 }],
  });
  fireEvent.press(screen.getByRole("button", { name: "Edit recipe Saved dinner" }));
  await act(async () => resolveLoad({
    id: "recipe-a", version: 2, name: "Unavailable", servings: 2,
    ingredients: [{ id: "missing", kind: "product", productId: "product-missing", quantity: { value: 1, unit: "piece" } }],
  }));
  expect(screen.getByLabelText("Recipe name").props.value).toBe("Unavailable");
  expect(screen.getByText("Selected · product-missing")).toBeTruthy();
  expect(screen.getByText("This ingredient is absent from current pantry stock. Keep it or choose a stocked product.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save recipe and preview" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: "Use Pantry item 1 as recipe ingredient 1" }));
  expect(screen.getByText("Selected · Pantry item 1")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  expect(props.onSaveRecipe).toHaveBeenCalledWith({
    editing: { id: "recipe-a", version: 2 }, name: "Unavailable", servings: 2,
    ingredients: [{ id: "missing", productId: "product-1", quantity: 1, unit: "piece" }],
  });
});

test("cook creates a recipe from pinned saved-recipe ingredients without pantry stock", async () => {
  const onSaveRecipe = jest.fn().mockResolvedValue(false);
  render(<CookScreen
    pantry={[]}
    movements={[]}
    recipes={[
      { id: "roasted-veg", version: 3, name: "Roasted vegetables", servings: 4 },
      { id: "rice-base", version: 2, name: "Rice base", servings: 6 },
    ]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={onSaveRecipe}
    onPreviewRecipe={jest.fn()}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);

  expect(screen.queryByText("Add pantry stock before saving a recipe.")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Remove recipe ingredient 1" }));
  fireEvent.press(screen.getByRole("button", { name: "Add saved recipe ingredient" }));
  expect(screen.getByText("Selected · Roasted vegetables · pinned version 3")).toBeTruthy();
  const versionInput = screen.getByLabelText("Recipe ingredient 1 saved recipe version");
  fireEvent.changeText(versionInput, "3.5");
  expect(screen.getByRole("button", { name: "Save recipe and preview" })).toBeDisabled();
  fireEvent.changeText(versionInput, "3");
  fireEvent.press(screen.getByRole("button", { name: "Use saved recipe Rice base as ingredient 1" }));
  expect(screen.getByLabelText("Recipe ingredient 1 saved recipe version").props.value).toBe("2");
  expect(screen.getByLabelText("Recipe ingredient 1 saved recipe servings").props.value).toBe("6");
  fireEvent.changeText(screen.getByLabelText("Recipe ingredient 1 saved recipe servings"), "2.5");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    name: "Pantry recipe", servings: 1,
    ingredients: [{ kind: "recipe", recipeId: "rice-base", recipeVersion: 2, servings: 2.5 }],
  });
});

test("cook discovers pinned historical versions and ignores stale version-list responses", async () => {
  type Version = { id: string; version: number; name: string; servings: number };
  let resolveFirst!: (versions: Version[]) => void;
  const onLoadRecipeVersions = jest.fn((recipeId: string): Promise<Version[]> => {
    if (recipeId === "first") return new Promise((resolve) => { resolveFirst = resolve; });
    if (recipeId === "second") return Promise.resolve([
      { id: "second", version: 4, name: "Second now", servings: 5 },
      { id: "second", version: 1, name: "Second then", servings: 2 },
    ]);
    return Promise.reject(new Error("Unexpected recipe"));
  });
  const onSaveRecipe = jest.fn().mockResolvedValue(false);
  render(<CookScreen
    pantry={[]}
    movements={[]}
    recipes={[
      { id: "first", version: 3, name: "First", servings: 3 },
      { id: "second", version: 4, name: "Second", servings: 5 },
    ]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={onSaveRecipe}
    onLoadRecipeVersions={onLoadRecipeVersions}
    onPreviewRecipe={jest.fn()}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);

  fireEvent.press(screen.getByRole("button", { name: "Remove recipe ingredient 1" }));
  fireEvent.press(screen.getByRole("button", { name: "Add saved recipe ingredient" }));
  fireEvent.press(screen.getByRole("button", { name: "Show saved versions for ingredient 1" }));
  expect(screen.getByText("Loading versions…")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Use saved recipe Second as ingredient 1" }));
  await act(async () => resolveFirst([{ id: "first", version: 3, name: "First", servings: 3 }]));
  expect(screen.queryByRole("button", { name: "Use saved recipe version 3 for ingredient 1" })).toBeNull();

  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Show saved versions for ingredient 1" })));
  expect(onLoadRecipeVersions).toHaveBeenLastCalledWith("second");
  expect(screen.getByText("Version 4 · Second now · 5 servings ✓")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Use saved recipe version 1 for ingredient 1" }));
  expect(screen.getByLabelText("Recipe ingredient 1 saved recipe version").props.value).toBe("1");
  expect(screen.getByLabelText("Recipe ingredient 1 saved recipe servings").props.value).toBe("5");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    name: "Pantry recipe", servings: 1,
    ingredients: [{ kind: "recipe", recipeId: "second", recipeVersion: 1, servings: 5 }],
  });
});

test("cook shows missing pinned versions and allows retry after a failed version lookup", async () => {
  const onLoadRecipeVersions = jest.fn()
    .mockRejectedValueOnce(new Error("History temporarily unavailable"))
    .mockResolvedValueOnce([{ id: "first", version: 2, name: "Available", servings: 1 }]);
  render(<CookScreen
    pantry={[]}
    movements={[]}
    recipes={[{ id: "first", version: 3, name: "First", servings: 3 }]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={jest.fn()}
    onLoadRecipeVersions={onLoadRecipeVersions}
    onPreviewRecipe={jest.fn()}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);
  fireEvent.press(screen.getByRole("button", { name: "Remove recipe ingredient 1" }));
  fireEvent.press(screen.getByRole("button", { name: "Add saved recipe ingredient" }));
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Show saved versions for ingredient 1" })));
  expect(screen.getByText("History temporarily unavailable")).toBeTruthy();
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Show saved versions for ingredient 1" })));
  expect(screen.getByText("The pinned version is absent from the saved version list. Choose an available version or check the number.")).toBeTruthy();
  expect(screen.getByLabelText("Recipe ingredient 1 saved recipe version").props.value).toBe("3");
});

test("cook copies nested recipes with pinned references and fresh ingredient identities", async () => {
  const onSaveRecipe = jest.fn().mockResolvedValue(false);
  render(<CookScreen
    pantry={[]}
    movements={[]}
    recipes={[
      { id: "parent", version: 3, name: "Dinner", servings: 2 },
      { id: "child", version: 5, name: "Sauce", servings: 4 },
    ]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={onSaveRecipe}
    onLoadRecipeForEdit={jest.fn().mockResolvedValue({
      id: "parent", version: 3, name: "Dinner", servings: 2,
      ingredients: [{ id: "sauce-reference", kind: "recipe", recipeId: "child", recipeVersion: 2, servings: 1.5 }],
    })}
    onPreviewRecipe={jest.fn()}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);

  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Copy recipe Dinner" })));
  expect(screen.getByText("Selected · Sauce · pinned version 2")).toBeTruthy();
  expect(screen.getByLabelText("Recipe ingredient 1 saved recipe servings").props.value).toBe("1.5");
  fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" }));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    creatingId: expect.stringMatching(/^mobile:recipe-copy:/),
    name: "Dinner (copy)", servings: 2,
    ingredients: [{ kind: "recipe", recipeId: "child", recipeVersion: 2, servings: 1.5 }],
  });
});

test("cook retains saved ingredient and substitution references when their products are out of stock", async () => {
  const onSaveRecipe = jest.fn().mockResolvedValue(false);
  render(<CookScreen
    pantry={[]}
    movements={[]}
    recipes={[{ id: "recipe-old", version: 5, name: "Old favorites", servings: 2 }]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={onSaveRecipe}
    onLoadRecipeForEdit={jest.fn().mockResolvedValue({
      id: "recipe-old", version: 5, name: "Old favorites", servings: 2,
      ingredients: [{
        id: "saved-ingredient", kind: "product", productId: "missing-primary",
        quantity: { value: 0.5, unit: "kg" },
        substitutions: [{
          id: "saved-substitution", productId: "missing-alternative",
          quantity: { value: 125, unit: "g" }, status: "exact",
          provenance: { kind: "recipe_author" },
        }],
      }],
    })}
    onPreviewRecipe={jest.fn()}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);

  expect(screen.getByText("No stocked products are available. You can keep existing ingredients or use a saved recipe.")).toBeTruthy();
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Edit recipe Old favorites" })));
  expect(screen.getByText("No stocked products are available. You can keep existing ingredients or use a saved recipe.")).toBeTruthy();
  expect(screen.getByText("Selected · missing-primary")).toBeTruthy();
  expect(screen.getByText("Selected · missing-alternative")).toBeTruthy();
  expect(screen.getByText("This substitution is absent from current pantry stock. Keep it or choose a stocked product.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save recipe and preview" })).toBeEnabled();
  fireEvent.changeText(screen.getByLabelText("Recipe name"), "Updated favorites");
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" })));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    editing: { id: "recipe-old", version: 5 }, name: "Updated favorites", servings: 2,
    ingredients: [{
      id: "saved-ingredient", productId: "missing-primary", quantity: 0.5, unit: "kg",
      substitutions: [{
        id: "saved-substitution", productId: "missing-alternative",
        quantity: 125, unit: "g", status: "exact", provenance: { kind: "recipe_author" },
      }],
    }],
  });
});

test("cook restores any earlier saved recipe version as a new latest revision", async () => {
  const onSaveRecipe = jest.fn(async () => true);
  const onLoadRecipeForEdit = jest.fn(async () => ({
    id: "recipe-soup", version: 2, name: "Original soup", servings: 5,
    ingredients: [{
      id: "historical-ingredient", kind: "product" as const, productId: "retired-product",
      quantity: { value: 0.75, unit: "kg" as const },
      substitutions: [{
        id: "historical-substitution", productId: "retired-substitute",
        quantity: { value: 200, unit: "g" as const }, status: "exact" as const,
        provenance: { kind: "recipe_author" as const },
      }],
    }],
  }));
  render(<CookScreen
    pantry={[]}
    movements={[]}
    recipes={[{ id: "recipe-soup", version: 4, name: "Modern soup", servings: 3 }]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={onSaveRecipe}
    onLoadRecipeForEdit={onLoadRecipeForEdit}
    onPreviewRecipe={jest.fn()}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);

  fireEvent.press(screen.getByRole("button", { name: "Browse versions of Modern soup" }));
  const versionInput = screen.getByLabelText("Earlier version of Modern soup");
  expect(versionInput.props.value).toBe("3");
  expect(screen.getByText(/Saving it creates version 5/)).toBeTruthy();
  fireEvent.changeText(versionInput, "4");
  expect(screen.getByRole("button", { name: "Load earlier version of Modern soup" })).toBeDisabled();
  fireEvent.changeText(versionInput, "0");
  expect(screen.getByRole("button", { name: "Load earlier version of Modern soup" })).toBeDisabled();
  fireEvent.changeText(versionInput, "1.5");
  expect(screen.getByRole("button", { name: "Load earlier version of Modern soup" })).toBeDisabled();
  fireEvent.changeText(versionInput, "2");
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Load earlier version of Modern soup" })));
  expect(onLoadRecipeForEdit).toHaveBeenCalledWith({ id: "recipe-soup", version: 2, name: "Modern soup", servings: 3 });
  expect(screen.getByText("Restore Modern soup · version 2 into version 5")).toBeTruthy();
  expect(screen.getByLabelText("Recipe name").props.value).toBe("Original soup");
  expect(screen.getByLabelText("Recipe servings").props.value).toBe("5");
  expect(screen.getByText("Selected · retired-product")).toBeTruthy();
  expect(screen.getByText("Selected · retired-substitute")).toBeTruthy();
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" })));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    editing: { id: "recipe-soup", version: 4 }, name: "Original soup", servings: 5,
    ingredients: [{
      id: "historical-ingredient", productId: "retired-product", quantity: 0.75, unit: "kg",
      substitutions: [{
        id: "historical-substitution", productId: "retired-substitute", quantity: 200, unit: "g",
        status: "exact", provenance: { kind: "recipe_author" },
      }],
    }],
  });
  await waitFor(() => expect(screen.queryByText("Restore Modern soup · version 2 into version 5")).toBeNull());
  expect(screen.queryByLabelText("Earlier version of Modern soup")).toBeNull();
  expect(screen.getByText("No stocked products are available. You can keep existing ingredients or use a saved recipe.")).toBeTruthy();
});

test("cook discovers sparse historical recipe versions and restores a chosen revision", async () => {
  const recipe = { id: "recipe-soup", version: 4, name: "Modern soup", servings: 3 };
  const onLoadRecipeVersions = jest.fn().mockResolvedValue([
    recipe,
    { ...recipe, version: 2, name: "Family soup", servings: 5 },
    { ...recipe, version: 1, name: "First soup", servings: 2 },
  ]);
  const onLoadRecipeForEdit = jest.fn().mockResolvedValue({
    id: recipe.id, version: 1, name: "First soup", servings: 2,
    ingredients: [{
      id: "historical-ingredient", kind: "product", productId: "retired-product",
      quantity: { value: 1, unit: "piece" },
    }],
  });
  const onSaveRecipe = jest.fn().mockResolvedValue(true);
  render(<CookScreen
    pantry={[]} movements={[]} recipes={[recipe]} preparedDishes={[]}
    preview={null} selectedRecipeId={null} busy={false} message={null} error={null}
    onSaveRecipe={onSaveRecipe}
    onLoadRecipeForEdit={onLoadRecipeForEdit}
    onLoadRecipeVersions={onLoadRecipeVersions}
    onPreviewRecipe={jest.fn()} onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()} onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()} onFreezePreparedDish={jest.fn()} onBack={jest.fn()}
  />);

  fireEvent.press(screen.getByRole("button", { name: "Browse versions of Modern soup" }));
  expect(screen.getByText("Loading earlier recipe versions…")).toBeTruthy();
  await waitFor(() => expect(screen.getByRole("button", { name: "Restore version 2 of Modern soup" })).toBeTruthy());
  expect(onLoadRecipeVersions).toHaveBeenCalledWith("recipe-soup");
  expect(screen.queryByRole("button", { name: "Restore version 4 of Modern soup" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Restore version 3 of Modern soup" })).toBeNull();
  expect(screen.getByText("Version 2 · Family soup · 5 servings ✓")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Earlier version of Modern soup"), "3");
  expect(screen.getByText("That earlier version is absent from the saved version list.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Load earlier version of Modern soup" })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Restore version 1 of Modern soup" }));
  expect(screen.getByText("Version 1 · First soup · 2 servings ✓")).toBeTruthy();
  expect(screen.getByLabelText("Earlier version of Modern soup").props.value).toBe("1");
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Load earlier version of Modern soup" })));
  expect(onLoadRecipeForEdit).toHaveBeenCalledWith({ ...recipe, version: 1 });
  expect(screen.getByText("Restore Modern soup · version 1 into version 5")).toBeTruthy();
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" })));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    editing: { id: "recipe-soup", version: 4 }, name: "First soup", servings: 2,
    ingredients: [{
      id: "historical-ingredient", productId: "retired-product", quantity: 1, unit: "piece",
    }],
  });
});

test("cook retries failed restoration history without losing manual entry", async () => {
  const recipe = { id: "recipe-soup", version: 4, name: "Modern soup", servings: 3 };
  const onLoadRecipeVersions = jest.fn()
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValue([{ ...recipe, version: 2, name: "Family soup" }]);
  render(<CookScreen
    pantry={[]} movements={[]} recipes={[recipe]} preparedDishes={[]}
    preview={null} selectedRecipeId={null} busy={false} message={null} error={null}
    onSaveRecipe={jest.fn()} onLoadRecipeForEdit={jest.fn()} onLoadRecipeVersions={onLoadRecipeVersions}
    onPreviewRecipe={jest.fn()} onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()} onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()} onFreezePreparedDish={jest.fn()} onBack={jest.fn()}
  />);
  fireEvent.press(screen.getByRole("button", { name: "Browse versions of Modern soup" }));
  await waitFor(() => expect(screen.getByText("Could not load earlier versions. Offline")).toBeTruthy());
  fireEvent.changeText(screen.getByLabelText("Earlier version of Modern soup"), "2");
  expect(screen.getByRole("button", { name: "Load earlier version of Modern soup" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: "Retry earlier versions of Modern soup" }));
  await waitFor(() => expect(screen.getByText("Version 2 · Family soup · 3 servings ✓")).toBeTruthy());
  expect(onLoadRecipeVersions).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Could not load earlier versions. Offline")).toBeNull();
});

test("cook discards obsolete restoration version responses after switching or hiding recipes", async () => {
  const recipes = [
    { id: "recipe-a", version: 4, name: "Soup A", servings: 3 },
    { id: "recipe-b", version: 3, name: "Soup B", servings: 2 },
  ];
  const pending: Record<string, (versions: typeof recipes) => void> = {};
  const onLoadRecipeVersions = jest.fn((recipeId: string) => new Promise<typeof recipes>((resolve) => {
    pending[recipeId] = resolve;
  }));
  render(<CookScreen
    pantry={[]} movements={[]} recipes={recipes} preparedDishes={[]}
    preview={null} selectedRecipeId={null} busy={false} message={null} error={null}
    onSaveRecipe={jest.fn()} onLoadRecipeForEdit={jest.fn()} onLoadRecipeVersions={onLoadRecipeVersions}
    onPreviewRecipe={jest.fn()} onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()} onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()} onFreezePreparedDish={jest.fn()} onBack={jest.fn()}
  />);
  fireEvent.press(screen.getByRole("button", { name: "Browse versions of Soup A" }));
  fireEvent.press(screen.getByRole("button", { name: "Browse versions of Soup B" }));
  await act(async () => pending["recipe-b"]([{ ...recipes[1], version: 1 }]));
  expect(screen.getByText("Version 1 · Soup B · 2 servings ✓")).toBeTruthy();
  await act(async () => pending["recipe-a"]([{ ...recipes[0], version: 2 }]));
  expect(screen.getByText("Version 1 · Soup B · 2 servings ✓")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Restore version 2 of Soup A" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Browse versions of Soup A" }));
  fireEvent.press(screen.getByRole("button", { name: "Browse versions of Soup A" }));
  await act(async () => pending["recipe-a"]([{ ...recipes[0], version: 3 }]));
  expect(screen.queryByLabelText("Earlier version of Soup A")).toBeNull();
  expect(screen.queryByRole("button", { name: "Restore version 3 of Soup A" })).toBeNull();
});

test("cook copies saved recipes into a separate identity while preserving unavailable ingredients", async () => {
  const onSaveRecipe = jest.fn().mockResolvedValue(false);
  const onLoadRecipeForEdit = jest.fn().mockResolvedValue({
    id: "recipe-old", version: 5, name: "Old favorites", servings: 2,
    ingredients: [{
      id: "saved-ingredient", kind: "product", productId: "missing-primary",
      quantity: { value: 0.5, unit: "kg" },
      substitutions: [{
        id: "saved-substitution", productId: "missing-alternative",
        quantity: { value: 125, unit: "g" }, status: "exact",
        provenance: { kind: "recipe_author" },
      }],
    }],
  });
  render(<CookScreen
    pantry={[]}
    movements={[]}
    recipes={[{ id: "recipe-old", version: 5, name: "Old favorites", servings: 2 }]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={onSaveRecipe}
    onLoadRecipeForEdit={onLoadRecipeForEdit}
    onPreviewRecipe={jest.fn()}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);

  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Copy recipe Old favorites" })));
  expect(onLoadRecipeForEdit).toHaveBeenCalledWith({ id: "recipe-old", version: 5, name: "Old favorites", servings: 2 });
  expect(screen.getByText("Copy Old favorites as a new recipe")).toBeTruthy();
  expect(screen.getByLabelText("Recipe name").props.value).toBe("Old favorites (copy)");
  expect(screen.getByLabelText("Recipe servings").props.value).toBe("2");
  expect(screen.getByLabelText("Recipe ingredient 1 amount").props.value).toBe("0.5");
  expect(screen.getByText("Selected · missing-primary")).toBeTruthy();
  expect(screen.getByText("Selected · missing-alternative")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save recipe and preview" })).toBeEnabled();
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" })));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    creatingId: expect.stringMatching(/^mobile:recipe-copy:/),
    name: "Old favorites (copy)", servings: 2,
    ingredients: [{
      productId: "missing-primary", quantity: 0.5, unit: "kg",
      substitutions: [{
        productId: "missing-alternative", quantity: 125, unit: "g",
        status: "exact", provenance: { kind: "recipe_author" },
      }],
    }],
  });
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" })));
  expect(onSaveRecipe.mock.calls[1][0].creatingId).toBe(onSaveRecipe.mock.calls[0][0].creatingId);
  fireEvent.press(screen.getByRole("button", { name: "Cancel recipe editing" }));
  expect(screen.queryByText("Copy Old favorites as a new recipe")).toBeNull();
  expect(screen.getByText("No stocked products are available. You can keep existing ingredients or use a saved recipe.")).toBeTruthy();
});

test("cook can save a stocked recipe copy and return to new recipe creation", async () => {
  const onSaveRecipe = jest.fn().mockResolvedValue(true);
  render(<CookScreen
    pantry={[pantryItem(1), pantryItem(2)]}
    movements={[]}
    recipes={[{ id: "recipe-old", version: 2, name: "Saved soup", servings: 3 }]}
    preparedDishes={[]}
    preview={null}
    selectedRecipeId={null}
    busy={false}
    message={null}
    error={null}
    onSaveRecipe={onSaveRecipe}
    onLoadRecipeForEdit={jest.fn().mockResolvedValue({
      id: "recipe-old", version: 2, name: "Saved soup", servings: 3,
      ingredients: [{ id: "old-ingredient", kind: "product", productId: "product-1", quantity: { value: 2, unit: "kg" } }],
    })}
    onPreviewRecipe={jest.fn()}
    onAddMissingToShopping={jest.fn()}
    onCookRecipe={jest.fn()}
    onEatPreparedDish={jest.fn()}
    onClosePreparedDish={jest.fn()}
    onFreezePreparedDish={jest.fn()}
    onBack={jest.fn()}
  />);

  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Copy recipe Saved soup" })));
  fireEvent.press(screen.getByRole("button", { name: "Use Pantry item 2 as recipe ingredient 1" }));
  expect(screen.getByText("Selected · Pantry item 2")).toBeTruthy();
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Save recipe and preview" })));
  expect(onSaveRecipe).toHaveBeenCalledWith({
    creatingId: expect.stringMatching(/^mobile:recipe-copy:/),
    name: "Saved soup (copy)", servings: 3,
    ingredients: [{ productId: "product-2", quantity: 2, unit: "piece" }],
  });
  await waitFor(() => expect(screen.queryByText("Copy Saved soup as a new recipe")).toBeNull());
  expect(screen.getByLabelText("Recipe name").props.value).toBe("Pantry recipe");
});

test("cook reviews deterministic lot deductions before committing", () => {
  const onCookRecipe = jest.fn();
  const pantry = [pantryItem(1)];
  const preview = {
    recipe: { id: "recipe-ready", version: 2, name: "Ready bowl" },
    servings: 1,
    availability: {
      status: "exact" as const,
      issues: [],
      demands: [{
        ingredientPath: ["ingredient-1"],
        productId: pantry[0].productId,
        required: { value: 1, unit: "piece" as const },
        available: { value: 2, unit: "piece" as const },
        missing: { value: 0, unit: "piece" as const },
        status: "exact" as const,
        candidateLots: [{
          lotId: pantry[0].lotId,
          remaining: { value: 2, unit: "piece" as const, dimension: "count" as const },
          conversion: {
            status: "exact" as const,
            input: { value: 2, unit: "piece" as const },
            output: { value: 2, unit: "piece" as const },
            path: [],
          },
        }],
        conversionGapLotIds: [],
      }],
    },
  };

  render(
    <CookScreen
      pantry={pantry}
      movements={[]}
      recipes={[{ id: "recipe-ready", version: 2, name: "Ready bowl", servings: 1 }]}
      preparedDishes={[]}
      preview={preview}
      selectedRecipeId="recipe-ready"
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={jest.fn()}
      onPreviewRecipe={jest.fn()}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={onCookRecipe}
      onEatPreparedDish={jest.fn()}
      onClosePreparedDish={jest.fn()}
      onFreezePreparedDish={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText("Review ingredient use")).toBeTruthy();
  expect(screen.getByText("Use 1× from Pantry item 1")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Cook Ready bowl" }));
  expect(onCookRecipe).toHaveBeenCalledWith(preview, [{
    ingredientPath: ["ingredient-1"],
    lotId: pantry[0].lotId,
    expectedRemaining: pantry[0].remaining,
    quantity: 1,
    unit: "piece",
  }]);
});

test("cook re-previews scaled servings before committing", () => {
  const pantry = [{ ...pantryItem(1), remaining: 4, acquired: 4 }];
  const onPreviewRecipe = jest.fn();
  const onCookRecipe = jest.fn();
  const preview = {
    recipe: { id: "recipe-scaled", version: 1, name: "Scaled bowl" },
    servings: 1,
    availability: {
      status: "exact" as const,
      issues: [],
      demands: [{
        ingredientPath: ["ingredient-1"],
        productId: pantry[0].productId,
        required: { value: 1, unit: "piece" as const },
        available: { value: 4, unit: "piece" as const },
        missing: { value: 0, unit: "piece" as const },
        status: "exact" as const,
        candidateLots: [{
          lotId: pantry[0].lotId,
          remaining: { value: 4, unit: "piece" as const, dimension: "count" as const },
          conversion: {
            status: "exact" as const,
            input: { value: 4, unit: "piece" as const },
            output: { value: 4, unit: "piece" as const },
            path: [],
          },
        }],
        conversionGapLotIds: [],
      }],
    },
  };
  const scaledPreview = {
    ...preview,
    servings: 2,
    availability: {
      ...preview.availability,
      demands: [{
        ...preview.availability.demands[0],
        required: { value: 2, unit: "piece" as const },
      }],
    },
  };
  const props = {
    pantry,
    movements: [],
    recipes: [{ id: "recipe-scaled", version: 1, name: "Scaled bowl", servings: 1 }],
    preparedDishes: [],
    selectedRecipeId: "recipe-scaled",
    busy: false,
    message: null,
    error: null,
    onSaveRecipe: jest.fn(),
    onPreviewRecipe,
    onAddMissingToShopping: jest.fn(),
    onCookRecipe,
    onReviewedIngredientAmountsChange: jest.fn(),
    onEatPreparedDish: jest.fn(),
    onClosePreparedDish: jest.fn(),
    onFreezePreparedDish: jest.fn(),
    onBack: jest.fn(),
  };
  const view = render(<CookScreen {...props} preview={preview} />);

  fireEvent.changeText(screen.getByLabelText("Servings to cook"), "2");
  expect(screen.getByRole("button", { name: "Cook Scaled bowl" })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Update preview for servings" }));
  expect(onPreviewRecipe).toHaveBeenCalledWith(
    { id: "recipe-scaled", version: 1, name: "Scaled bowl", servings: 2 },
    [],
  );

  view.rerender(<CookScreen {...props} preview={scaledPreview} />);
  expect(screen.getByLabelText("Servings to cook").props.value).toBe("2");
  expect(screen.getByText("Prepared yield 2×")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cook Scaled bowl" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: "Cook Scaled bowl" }));

  expect(onCookRecipe).toHaveBeenCalledWith(scaledPreview, [{
    ingredientPath: ["ingredient-1"],
    lotId: pantry[0].lotId,
    expectedRemaining: pantry[0].remaining,
    quantity: 2,
    unit: "piece",
  }]);
});

test("cook makes estimated stock conversions visible before committing", () => {
  const pantry = [pantryItem(1)];
  const preview = {
    recipe: { id: "recipe-estimated", version: 1, name: "Estimated bowl" },
    servings: 1,
    availability: {
      status: "estimated" as const,
      issues: [],
      demands: [{
        ingredientPath: ["ingredient-1"],
        productId: pantry[0].productId,
        required: { value: 100, unit: "g" as const },
        available: { value: 200, unit: "g" as const },
        missing: { value: 0, unit: "g" as const },
        status: "estimated" as const,
        candidateLots: [{
          lotId: pantry[0].lotId,
          remaining: { value: 2, unit: "piece" as const, dimension: "count" as const },
          conversion: {
            status: "estimated" as const,
            input: { value: 2, unit: "piece" as const },
            output: { value: 200, unit: "g" as const },
            path: [{
              edgeId: "product-1:piece:g",
              fromUnit: "piece" as const,
              toUnit: "g" as const,
              factor: 100,
              status: "estimated" as const,
              provenance: { kind: "package_label" },
            }],
          },
        }],
        conversionGapLotIds: [],
      }],
    },
  };

  render(
    <CookScreen
      pantry={pantry}
      movements={[]}
      recipes={[{ id: "recipe-estimated", version: 1, name: "Estimated bowl", servings: 1 }]}
      preparedDishes={[]}
      preview={preview}
      selectedRecipeId="recipe-estimated"
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={jest.fn()}
      onPreviewRecipe={jest.fn()}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={jest.fn()}
      onEatPreparedDish={jest.fn()}
      onClosePreparedDish={jest.fn()}
      onFreezePreparedDish={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText("Estimated stock conversion · 1× ≈ 100 g · package label")).toBeTruthy();
});

test("cook re-previews and commits reviewed amounts for multiple ingredients", () => {
  const pantry = [pantryItem(1), pantryItem(2)];
  const onPreviewRecipe = jest.fn();
  const onCookRecipe = jest.fn();
  const onReviewedIngredientAmountsChange = jest.fn();
  const preview = {
    recipe: { id: "recipe-reviewed", version: 3, name: "Reviewed bowl" },
    servings: 1,
    availability: {
      status: "exact" as const,
      issues: [],
      demands: [
        {
          ingredientPath: ["ingredient-1"],
          productId: pantry[0].productId,
          required: { value: 1, unit: "piece" as const },
          available: { value: 2, unit: "piece" as const },
          missing: { value: 0, unit: "piece" as const },
          status: "exact" as const,
          candidateLots: [{
            lotId: pantry[0].lotId,
            remaining: { value: 2, unit: "piece" as const, dimension: "count" as const },
            conversion: {
              status: "exact" as const,
              input: { value: 2, unit: "piece" as const },
              output: { value: 2, unit: "piece" as const },
              path: [],
            },
          }],
          conversionGapLotIds: [],
        },
        {
          ingredientPath: ["ingredient-2"],
          productId: pantry[1].productId,
          required: { value: 0.5, unit: "piece" as const },
          available: { value: 3, unit: "piece" as const },
          missing: { value: 0, unit: "piece" as const },
          status: "exact" as const,
          candidateLots: [{
            lotId: pantry[1].lotId,
            remaining: { value: 3, unit: "piece" as const, dimension: "count" as const },
            conversion: {
              status: "exact" as const,
              input: { value: 3, unit: "piece" as const },
              output: { value: 3, unit: "piece" as const },
              path: [],
            },
          }],
          conversionGapLotIds: [],
        },
      ],
    },
  };
  const reviewedOverrides = [
    { ingredientPath: ["ingredient-1"], quantity: { value: 1.5, unit: "piece" as const } },
    { ingredientPath: ["ingredient-2"], quantity: { value: 1, unit: "piece" as const } },
  ];
  const reviewedPreview = {
    ...preview,
    availability: {
      ...preview.availability,
      demands: [
        { ...preview.availability.demands[0], required: reviewedOverrides[0].quantity },
        { ...preview.availability.demands[1], required: reviewedOverrides[1].quantity },
      ],
    },
  };
  const baseProps = {
    pantry,
    movements: [],
    recipes: [{ id: "recipe-reviewed", version: 3, name: "Reviewed bowl", servings: 1 }],
    preparedDishes: [],
    selectedRecipeId: "recipe-reviewed",
    busy: false,
    message: null,
    error: null,
    onSaveRecipe: jest.fn(),
    onPreviewRecipe,
    onAddMissingToShopping: jest.fn(),
    onCookRecipe,
    onReviewedIngredientAmountsChange,
    onEatPreparedDish: jest.fn(),
    onClosePreparedDish: jest.fn(),
    onFreezePreparedDish: jest.fn(),
    onBack: jest.fn(),
  };
  const view = render(<CookScreen {...baseProps} preview={preview} />);

  fireEvent.changeText(screen.getByLabelText("Actual amount used for Pantry item 1 (ingredient-1)"), "1.5");
  fireEvent.changeText(screen.getByLabelText("Actual amount used for Pantry item 2 (ingredient-2)"), "1");
  expect(onReviewedIngredientAmountsChange).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "Cook Reviewed bowl" })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Update preview with reviewed amounts" }));

  expect(onPreviewRecipe).toHaveBeenCalledWith(
    { id: "recipe-reviewed", version: 3, name: "Reviewed bowl", servings: 1 },
    reviewedOverrides,
  );

  view.rerender(<CookScreen {...baseProps} preview={reviewedPreview} />);
  expect(screen.getByRole("button", { name: "Cook Reviewed bowl" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: "Cook Reviewed bowl" }));

  expect(onCookRecipe).toHaveBeenCalledWith(reviewedPreview, [
    {
      ingredientPath: ["ingredient-1"],
      lotId: pantry[0].lotId,
      expectedRemaining: pantry[0].remaining,
      quantity: 1.5,
      unit: "piece",
    },
    {
      ingredientPath: ["ingredient-2"],
      lotId: pantry[1].lotId,
      expectedRemaining: pantry[1].remaining,
      quantity: 1,
      unit: "piece",
    },
  ], reviewedOverrides);

  fireEvent.changeText(screen.getByLabelText("Servings to cook"), "2");
  fireEvent.press(screen.getByRole("button", { name: "Update preview for servings" }));
  expect(onPreviewRecipe).toHaveBeenLastCalledWith(
    { id: "recipe-reviewed", version: 3, name: "Reviewed bowl", servings: 2 },
    [],
  );
});

test("cook re-previews stored substitutions before committing batch-specific ingredient use", () => {
  const pantry = [pantryItem(1), pantryItem(2)];
  const onPreviewRecipe = jest.fn();
  const onCookRecipe = jest.fn();
  const onReviewedIngredientAmountsChange = jest.fn();
  const recipeDefinition = {
    id: "recipe-substitution",
    version: 4,
    name: "Substitution bowl",
    servings: 1,
    ingredients: [{
      id: "ingredient-1",
      kind: "product" as const,
      productId: pantry[0].productId,
      quantity: { value: 1, unit: "piece" as const },
      substitutions: [{
        id: "use-second-product",
        productId: pantry[1].productId,
        quantity: { value: 0.5, unit: "piece" as const },
        status: "estimated" as const,
        provenance: { kind: "package_label" },
      }],
    }],
  };
  const originalPreview = {
    recipe: { id: recipeDefinition.id, version: recipeDefinition.version, name: recipeDefinition.name },
    servings: 1,
    availability: {
      status: "exact" as const,
      issues: [],
      demands: [{
        ingredientPath: ["ingredient-1"],
        productId: pantry[0].productId,
        required: { value: 1, unit: "piece" as const },
        available: { value: 2, unit: "piece" as const },
        missing: { value: 0, unit: "piece" as const },
        status: "exact" as const,
        candidateLots: [{
          lotId: pantry[0].lotId,
          remaining: { value: 2, unit: "piece" as const, dimension: "count" as const },
          conversion: {
            status: "exact" as const,
            input: { value: 2, unit: "piece" as const },
            output: { value: 2, unit: "piece" as const },
            path: [],
          },
        }],
        conversionGapLotIds: [],
      }],
    },
  };
  const substitutedPreview = {
    ...originalPreview,
    availability: {
      status: "estimated" as const,
      issues: [],
      demands: [{
        ingredientPath: ["ingredient-1"],
        productId: pantry[1].productId,
        required: { value: 0.5, unit: "piece" as const },
        available: { value: 3, unit: "piece" as const },
        missing: { value: 0, unit: "piece" as const },
        status: "estimated" as const,
        candidateLots: [{
          lotId: pantry[1].lotId,
          remaining: { value: 3, unit: "piece" as const, dimension: "count" as const },
          conversion: {
            status: "exact" as const,
            input: { value: 3, unit: "piece" as const },
            output: { value: 3, unit: "piece" as const },
            path: [],
          },
        }],
        conversionGapLotIds: [],
      }],
    },
  };
  const reviewedSubstitutedPreview = {
    ...substitutedPreview,
    availability: {
      ...substitutedPreview.availability,
      demands: [{
        ...substitutedPreview.availability.demands[0],
        required: { value: 0.75, unit: "piece" as const },
      }],
    },
  };
  const selectionOverride = {
    ingredientPath: ["ingredient-1"],
    selection: { kind: "substitution" as const, substitutionId: "use-second-product" },
  };
  const reviewedOverride = {
    ...selectionOverride,
    quantity: { value: 0.75, unit: "piece" as const },
  };
  const baseProps = {
    lotReview: { onApplyCorrection: jest.fn(), onAssessFreshness: jest.fn() },
    onRefreshCook: jest.fn(),
    pantry,
    movements: [],
    recipes: [{ id: recipeDefinition.id, version: recipeDefinition.version, name: recipeDefinition.name, servings: 1 }],
    recipeDefinition,
    preparedDishes: [],
    selectedRecipeId: recipeDefinition.id,
    busy: false,
    message: null,
    error: null,
    onSaveRecipe: jest.fn(),
    onPreviewRecipe,
    onAddMissingToShopping: jest.fn(),
    onCookRecipe,
    onReviewedIngredientAmountsChange,
    onEatPreparedDish: jest.fn(),
    onClosePreparedDish: jest.fn(),
    onFreezePreparedDish: jest.fn(),
    onBack: jest.fn(),
  };
  const view = render(<CookScreen {...baseProps} preview={originalPreview} />);

  fireEvent.changeText(
    screen.getByLabelText("Actual amount used for Pantry item 1 (ingredient-1)"),
    "1.5",
  );
  expect(screen.getByText("Saved amount · 0.5× · package label")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Substitute · Pantry item 2 · estimated" }));
  expect(screen.getByRole("button", { name: "Cook Substitution bowl" })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Update preview with ingredient choices" }));

  expect(onPreviewRecipe).toHaveBeenNthCalledWith(
    1,
    { id: recipeDefinition.id, version: recipeDefinition.version, name: recipeDefinition.name, servings: 1 },
    [selectionOverride],
  );

  view.rerender(<CookScreen {...baseProps} preview={substitutedPreview} />);
  expect(screen.getByRole("button", { name: "Substitute · Pantry item 2 · estimated ✓" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cook Substitution bowl" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: /Check Pantry item 2 in Kitchen/ }));
  fireEvent.press(screen.getByRole("button", { name: "Mark Pantry item 2 to use soon" }));
  expect(baseProps.lotReview.onAssessFreshness).toHaveBeenCalledWith(pantry[1], "use_soon", undefined);
  fireEvent.press(screen.getByRole("button", { name: "Return and refresh recipe" }));
  expect(baseProps.onRefreshCook).toHaveBeenCalledWith([selectionOverride]);

  fireEvent.changeText(
    screen.getByLabelText("Actual amount used for Pantry item 2 (ingredient-1)"),
    "0.75",
  );
  expect(screen.getByRole("button", { name: "Cook Substitution bowl" })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Update preview with reviewed amounts" }));

  expect(onPreviewRecipe).toHaveBeenNthCalledWith(
    2,
    { id: recipeDefinition.id, version: recipeDefinition.version, name: recipeDefinition.name, servings: 1 },
    [reviewedOverride],
  );

  view.rerender(<CookScreen {...baseProps} preview={reviewedSubstitutedPreview} />);
  expect(screen.getByRole("button", { name: "Cook Substitution bowl" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: "Cook Substitution bowl" }));

  expect(onCookRecipe).toHaveBeenCalledWith(reviewedSubstitutedPreview, [{
    ingredientPath: ["ingredient-1"],
    lotId: pantry[1].lotId,
    expectedRemaining: pantry[1].remaining,
    quantity: 0.75,
    unit: "piece",
  }], [reviewedOverride]);
});

test("cook exposes stored substitutions from nested recipe ingredients", () => {
  const pantry = [pantryItem(1), pantryItem(2)];
  const onPreviewRecipe = jest.fn();
  const onCookRecipe = jest.fn();
  const recipeDefinition = {
    id: "recipe-nested",
    version: 1,
    name: "Nested bowl",
    servings: 1,
    ingredients: [{
      id: "sauce",
      kind: "recipe" as const,
      recipeId: "recipe-sauce",
      recipeVersion: 2,
      servings: 1,
    }],
  };
  const nestedRecipeDefinition = {
    id: "recipe-sauce",
    version: 2,
    name: "Sauce",
    servings: 1,
    ingredients: [{
      id: "ingredient-1",
      kind: "product" as const,
      productId: pantry[0].productId,
      quantity: { value: 1, unit: "piece" as const },
      substitutions: [{
        id: "nested-substitute",
        productId: pantry[1].productId,
        quantity: { value: 0.5, unit: "piece" as const },
        status: "estimated" as const,
        provenance: { kind: "recipe_author" },
      }],
    }],
  };
  const originalPreview = {
    recipe: { id: recipeDefinition.id, version: recipeDefinition.version, name: recipeDefinition.name },
    servings: 1,
    availability: {
      status: "exact" as const,
      issues: [],
      demands: [{
        ingredientPath: ["sauce", "ingredient-1"],
        productId: pantry[0].productId,
        required: { value: 1, unit: "piece" as const },
        available: { value: 2, unit: "piece" as const },
        missing: { value: 0, unit: "piece" as const },
        status: "exact" as const,
        candidateLots: [{
          lotId: pantry[0].lotId,
          remaining: { value: 2, unit: "piece" as const, dimension: "count" as const },
          conversion: {
            status: "exact" as const,
            input: { value: 2, unit: "piece" as const },
            output: { value: 2, unit: "piece" as const },
            path: [],
          },
        }],
        conversionGapLotIds: [],
      }],
    },
  };
  const substitutedPreview = {
    ...originalPreview,
    availability: {
      status: "estimated" as const,
      issues: [],
      demands: [{
        ...originalPreview.availability.demands[0],
        productId: pantry[1].productId,
        required: { value: 0.5, unit: "piece" as const },
        available: { value: 3, unit: "piece" as const },
        status: "estimated" as const,
        candidateLots: [{
          lotId: pantry[1].lotId,
          remaining: { value: 3, unit: "piece" as const, dimension: "count" as const },
          conversion: {
            status: "exact" as const,
            input: { value: 3, unit: "piece" as const },
            output: { value: 3, unit: "piece" as const },
            path: [],
          },
        }],
      }],
    },
  };
  const selectionOverride = {
    ingredientPath: ["sauce", "ingredient-1"],
    selection: { kind: "substitution" as const, substitutionId: "nested-substitute" },
  };
  const baseProps = {
    pantry,
    movements: [],
    recipes: [{ id: recipeDefinition.id, version: recipeDefinition.version, name: recipeDefinition.name, servings: 1 }],
    recipeDefinition,
    nestedRecipeDefinitions: [nestedRecipeDefinition],
    preparedDishes: [],
    selectedRecipeId: recipeDefinition.id,
    busy: false,
    message: null,
    error: null,
    onSaveRecipe: jest.fn(),
    onPreviewRecipe,
    onAddMissingToShopping: jest.fn(),
    onCookRecipe,
    onEatPreparedDish: jest.fn(),
    onClosePreparedDish: jest.fn(),
    onFreezePreparedDish: jest.fn(),
    onBack: jest.fn(),
  };
  const view = render(<CookScreen {...baseProps} preview={originalPreview} />);

  fireEvent.press(screen.getByRole("button", { name: "Substitute · Pantry item 2 · estimated" }));
  fireEvent.press(screen.getByRole("button", { name: "Update preview with ingredient choices" }));
  expect(onPreviewRecipe).toHaveBeenCalledWith(
    { id: recipeDefinition.id, version: recipeDefinition.version, name: recipeDefinition.name, servings: 1 },
    [selectionOverride],
  );

  view.rerender(<CookScreen {...baseProps} preview={substitutedPreview} />);
  expect(screen.getByRole("button", { name: "Substitute · Pantry item 2 · estimated ✓" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cook Nested bowl" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: "Cook Nested bowl" }));
  expect(onCookRecipe).toHaveBeenCalledWith(substitutedPreview, [{
    ingredientPath: ["sauce", "ingredient-1"],
    lotId: pantry[1].lotId,
    expectedRemaining: pantry[1].remaining,
    quantity: 0.5,
    unit: "piece",
  }], [selectionOverride]);
});

test("cook can link prior ingredient use and deduct only the remaining amount from current stock", () => {
  const onCookRecipe = jest.fn();
  const onLoadOlderRecordedUse = jest.fn();
  const pantry = [pantryItem(1)];
  const priorUse = {
    id: "movement-prior-use",
    kind: "consume",
    operationId: "operation-prior-use",
    lotId: pantry[0].lotId,
    productId: pantry[0].productId,
    displayName: pantry[0].displayName,
    quantity: 0.5,
    unit: "piece" as const,
    occurredAt: "2026-11-25T18:00:00.000Z",
  };
  const reversedUse = {
    ...priorUse,
    id: "movement-reversed",
    operationId: "operation-reversed",
    occurredAt: "2026-11-25T17:00:00.000Z",
  };
  const reversal = {
    ...priorUse,
    id: "movement-reversal",
    kind: "correction",
    operationId: "operation-reversal",
    quantity: 0.5,
    reversesMovementId: reversedUse.id,
  };
  const mealUse = {
    ...priorUse,
    id: "movement-meal",
    reason: "prepared_dish_meal" as const,
    occurredAt: "2026-11-25T18:05:00.000Z",
  };
  const linkedUse = {
    ...priorUse,
    id: "movement-linked",
    occurredAt: "2026-11-25T18:07:00.000Z",
    linkedPreparationId: "preparation-other",
  };
  const futureUse = { ...priorUse, id: "movement-future", occurredAt: "2099-01-01T00:00:00.000Z" };
  const invalidDateUse = { ...priorUse, id: "movement-invalid-date", occurredAt: "invalid" };
  const olderUse = { ...priorUse, id: "movement-older-use", occurredAt: "2026-11-20T18:00:00.000Z" };
  const backdatedReversedUse = { ...olderUse, id: "movement-backdated-reversed", isReversed: true };
  const movements = [priorUse, reversal, reversedUse, mealUse, linkedUse, futureUse, invalidDateUse];
  const preview = {
    recipe: { id: "recipe-linked", version: 1, name: "Linked bowl" },
    servings: 1,
    availability: {
      status: "exact" as const,
      issues: [],
      demands: [{
        ingredientPath: ["ingredient-1"],
        productId: pantry[0].productId,
        required: { value: 1, unit: "piece" as const },
        available: { value: 2, unit: "piece" as const },
        missing: { value: 0, unit: "piece" as const },
        status: "exact" as const,
        candidateLots: [{
          lotId: pantry[0].lotId,
          remaining: { value: 2, unit: "piece" as const, dimension: "count" as const },
          conversion: {
            status: "exact" as const,
            input: { value: 2, unit: "piece" as const },
            output: { value: 2, unit: "piece" as const },
            path: [],
          },
        }],
        conversionGapLotIds: [],
      }],
    },
  };

  const view = render(
    <CookScreen
      pantry={pantry}
      movements={movements}
      olderRecordedUseAvailable
      onLoadOlderRecordedUse={onLoadOlderRecordedUse}
      recipes={[{ id: "recipe-linked", version: 1, name: "Linked bowl", servings: 1 }]}
      preparedDishes={[]}
      preview={preview}
      selectedRecipeId="recipe-linked"
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={jest.fn()}
      onPreviewRecipe={jest.fn()}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={onCookRecipe}
      onEatPreparedDish={jest.fn()}
      onClosePreparedDish={jest.fn()}
      onFreezePreparedDish={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  fireEvent.press(screen.getByRole("button", { name: "Load older recorded use" }));
  expect(onLoadOlderRecordedUse).toHaveBeenCalledTimes(1);

  expect(screen.queryByRole("button", {
    name: `Link prior use of 0.5× ${reversedUse.displayName} from ${reversedUse.occurredAt}`,
  })).toBeNull();
  for (const ineligible of [mealUse, linkedUse, futureUse, invalidDateUse]) {
    expect(screen.queryByRole("button", {
      name: `Link prior use of 0.5× ${ineligible.displayName} from ${ineligible.occurredAt}`,
    })).toBeNull();
  }
  const demand = preview.availability.demands[0];
  const preparationTime = Date.parse("2026-11-25T18:30:00.000Z");
  expect(eligiblePriorUseMovements(demand, movements, preparationTime).map((movement) => movement.id))
    .toEqual([priorUse.id]);
  expect(eligiblePriorUseMovements(demand, [...movements, backdatedReversedUse], preparationTime).map((movement) => movement.id))
    .toEqual([priorUse.id]);
  expect(deriveCookInputs(preview, pantry, [...movements, backdatedReversedUse], {
    [JSON.stringify(demand.ingredientPath)]: backdatedReversedUse.id,
  }, preparationTime)).toBeNull();
  for (const ineligible of [reversedUse, mealUse, linkedUse, futureUse, invalidDateUse]) {
    expect(deriveCookInputs(preview, pantry, movements, {
      [JSON.stringify(demand.ingredientPath)]: ineligible.id,
    }, preparationTime)).toBeNull();
  }
  fireEvent.press(screen.getByRole("button", {
    name: `Link prior use of 0.5× ${priorUse.displayName} from ${priorUse.occurredAt}`,
  }));
  expect(screen.getByText("Already used 0.5× from Pantry item 1 · linked prior record")).toBeTruthy();
  expect(screen.getByText("Use 0.5× from Pantry item 1")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Cook Linked bowl" }));

  expect(onCookRecipe).toHaveBeenCalledWith(preview, [
    { ingredientPath: ["ingredient-1"], linkedMovementId: priorUse.id },
    {
      ingredientPath: ["ingredient-1"],
      lotId: pantry[0].lotId,
      expectedRemaining: pantry[0].remaining,
      quantity: 0.5,
      unit: "piece",
    },
  ]);

  view.rerender(
    <CookScreen
      pantry={pantry}
      movements={[priorUse, reversal, reversedUse, olderUse]}
      olderRecordedUseCount={1}
      olderRecordedUseAvailable={false}
      recipes={[{ id: "recipe-linked", version: 1, name: "Linked bowl", servings: 1 }]}
      preparedDishes={[]}
      preview={{ ...preview }}
      selectedRecipeId="recipe-linked"
      busy={false}
      message={null}
      error={null}
      onSaveRecipe={jest.fn()}
      onPreviewRecipe={jest.fn()}
      onAddMissingToShopping={jest.fn()}
      onCookRecipe={onCookRecipe}
      onEatPreparedDish={jest.fn()}
      onClosePreparedDish={jest.fn()}
      onFreezePreparedDish={jest.fn()}
      onBack={jest.fn()}
    />,
  );
  expect(screen.queryByText("Already used 0.5× from Pantry item 1 · linked prior record")).toBeNull();
  expect(screen.getByRole("button", {
    name: `Link prior use of 0.5× ${priorUse.displayName} from ${priorUse.occurredAt}`,
  })).toBeTruthy();
  expect(screen.getByText("1 older history movement loaded for ingredient selection.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Load older recorded use" })).toBeNull();
  fireEvent.press(screen.getByRole("button", {
    name: `Link prior use of 0.5× ${olderUse.displayName} from ${olderUse.occurredAt}`,
  }));
  fireEvent.press(screen.getByRole("button", { name: "Cook Linked bowl" }));
  expect(onCookRecipe).toHaveBeenLastCalledWith(expect.anything(), [
    { ingredientPath: ["ingredient-1"], linkedMovementId: olderUse.id },
    { ingredientPath: ["ingredient-1"], lotId: pantry[0].lotId, expectedRemaining: pantry[0].remaining, quantity: 0.5, unit: "piece" },
  ]);
});

test("cook allocation accumulates repeated use of one lot across demands", () => {
  const pantry = [pantryItem(2)];
  const preview = {
    recipe: { id: "recipe-shared-lot", version: 1, name: "Shared lot bowl" },
    servings: 1,
    availability: {
      status: "exact" as const,
      issues: [],
      demands: [
        {
          ingredientPath: ["ingredient-1"],
          productId: pantry[0].productId,
          required: { value: 1, unit: "piece" as const },
          available: { value: 3, unit: "piece" as const },
          missing: { value: 0, unit: "piece" as const },
          status: "exact" as const,
          candidateLots: [{
            lotId: pantry[0].lotId,
            remaining: { value: 3, unit: "piece" as const, dimension: "count" as const },
            conversion: {
              status: "exact" as const,
              input: { value: 3, unit: "piece" as const },
              output: { value: 3, unit: "piece" as const },
              path: [],
            },
          }],
          conversionGapLotIds: [],
        },
        {
          ingredientPath: ["ingredient-2"],
          productId: pantry[0].productId,
          required: { value: 1.5, unit: "piece" as const },
          available: { value: 2, unit: "piece" as const },
          missing: { value: 0, unit: "piece" as const },
          status: "exact" as const,
          candidateLots: [{
            lotId: pantry[0].lotId,
            remaining: { value: 2, unit: "piece" as const, dimension: "count" as const },
            conversion: {
              status: "exact" as const,
              input: { value: 2, unit: "piece" as const },
              output: { value: 2, unit: "piece" as const },
              path: [],
            },
          }],
          conversionGapLotIds: [],
        },
      ],
    },
  };

  expect(deriveCookInputs(preview, pantry)).toEqual([
    {
      ingredientPath: ["ingredient-1"],
      lotId: pantry[0].lotId,
      expectedRemaining: 3,
      quantity: 1,
      unit: "piece",
    },
    {
      ingredientPath: ["ingredient-2"],
      lotId: pantry[0].lotId,
      expectedRemaining: 3,
      quantity: 1.5,
      unit: "piece",
    },
  ]);
});

test("kitchen renders a long pantry and blocks mutations while recovery is busy", () => {
  const onRetryQueuedChanges = jest.fn();
  const onDiscardFailedChange = jest.fn();
  const failedOperation = failedStockOperation();
  const pantry = Array.from({ length: 24 }, (_, index) => pantryItem(index + 1));
  const props = kitchenProps({
    busy: true,
    pantry,
    failedOperations: [failedOperation],
    pending: 2,
    failedQueued: 1,
    onRetryQueuedChanges,
    onDiscardFailedChange,
  });
  const view = render(<KitchenScreen {...props} />);
  const lastItem = pantry.at(-1)!;

  expect(screen.queryByRole("button", { name: `View product details for ${lastItem.displayName}` })).toBeNull();
  expect(screen.getByText("Showing 5 of 24 matching pantry lots")).toBeTruthy();
  for (let index = 0; index < 4; index += 1) {
    fireEvent.press(screen.getByRole("button", { name: new RegExp("Show more pantry lots") }));
  }
  expect(screen.getByRole("button", { name: `View product details for ${lastItem.displayName}` })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Use all of Pantry item 1,/ })).toBeDisabled();
  expect(screen.getByRole("button", { name: /^Use all of Pantry item 1,/ })).toHaveStyle({ minHeight: 48 });
  expect(screen.getByLabelText("Actual remaining quantity for Pantry item 1")).toHaveStyle({ minHeight: 48 });
  expect(screen.getByRole("button", { name: "Retry queued changes · 2" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Discard failed change and continue" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Syncing household…" })).toBeDisabled();
  expect(screen.getByTestId("runtime-status")).toHaveTextContent(
    "SQLite v6 · 2 queued · 1 failed · review required",
  );

  view.rerender(<KitchenScreen {...props} busy={false} />);
  fireEvent.press(screen.getByRole("button", { name: "Retry queued changes · 2" }));
  fireEvent.press(screen.getByRole("button", { name: "Discard failed change and continue" }));
  expect(onRetryQueuedChanges).toHaveBeenCalledTimes(1);
  expect(onDiscardFailedChange).toHaveBeenCalledWith(failedOperation);
});

test("kitchen searches and focuses exact product lots with unit-safe totals and pagination", () => {
  const pantry = Array.from({ length: 7 }, (_, index) => pantryItem(index + 1));
  pantry[1] = { ...pantry[1], productId: pantry[0].productId, displayName: "Coffee", remaining: 2, acquired: 2, storeName: "Market One" };
  pantry[2] = { ...pantry[2], productId: pantry[0].productId, displayName: "Coffee", unit: "g", remaining: 200, acquired: 200, storeName: "Market Two" };
  pantry[0] = { ...pantry[0], displayName: "Coffee", remaining: 3, acquired: 3 };
  pantry[3] = { ...pantry[3], displayName: "Coffee", productId: "unrelated-coffee" };
  const onStockAction = jest.fn();
  const onApplyCorrection = jest.fn();
  render(<KitchenScreen {...kitchenProps({ pantry, onStockAction, onApplyCorrection })} />);

  expect(screen.getByText("Showing 5 of 7 matching pantry lots")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "View product details for Pantry item 7" })).toBeNull();
  expect(screen.getByText("5× + 200 g")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Show lots for Coffee" }));
  expect(screen.getByRole("button", { name: "Show lots for Coffee" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getByText("Showing 3 of 3 matching pantry lots")).toBeTruthy();
  expect(screen.queryByText("Pantry item 5")).toBeNull();

  const search = screen.getByLabelText("Search pantry by product or store");
  fireEvent.changeText(search, " MARKET TWO ");
  expect(screen.getByText("Showing 1 of 1 matching pantry lots")).toBeTruthy();
  expect(screen.getByText("Market Two")).toBeTruthy();
  fireEvent.changeText(search, "missing");
  expect(screen.getByText("No pantry lots match these filters.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Clear pantry filters" }));
  expect(screen.getByText("Showing 5 of 7 matching pantry lots")).toBeTruthy();
  expect(search.props.value).toBe("");
  fireEvent.press(screen.getByRole("button", { name: "Show more pantry lots (2 remaining)" }));
  expect(screen.getByRole("button", { name: "View product details for Pantry item 7" })).toBeTruthy();
  fireEvent.changeText(search, " coffee ");
  expect(screen.getByText("Showing 4 of 4 matching pantry lots")).toBeTruthy();
  expect(onStockAction).not.toHaveBeenCalled();
  expect(onApplyCorrection).not.toHaveBeenCalled();
});

test("Kitchen filters by exact storage location and unassigned lots without changing stock", () => {
  const pantry = [
    { ...pantryItem(1), location: null },
    { ...pantryItem(2), location: "fridge" },
    { ...pantryItem(3), location: "freezer" },
    { ...pantryItem(4), location: "fridge" },
  ];
  const onStockAction = jest.fn();
  const onRelocateLot = jest.fn();
  const onStartStocktake = jest.fn();
  const view = render(<KitchenScreen {...kitchenProps({ pantry, onStockAction, onRelocateLot, onStartStocktake })} />);

  expect(screen.getByText("Showing 4 of 4 matching pantry lots")).toBeTruthy();
  expect(screen.getByText("fridge · 2 lots")).toBeTruthy();
  const fridge = () => screen.getByRole("button", { name: "Show pantry stored in fridge" });
  fireEvent.press(fridge());
  expect(fridge().props.accessibilityState.selected).toBe(true);
  expect(screen.getByText("Showing 2 of 2 matching pantry lots")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Start stocktake in fridge" }));
  expect(onStartStocktake).toHaveBeenLastCalledWith("fridge");
  expect(screen.queryByRole("button", { name: "View product details for Pantry item 3" })).toBeNull();

  const search = screen.getByLabelText("Search pantry by product or store");
  fireEvent.changeText(search, "Pantry item 2");
  expect(screen.getByText("Showing 1 of 1 matching pantry lots")).toBeTruthy();
  fireEvent.changeText(search, "");
  fireEvent.press(screen.getByRole("button", { name: "Show pantry with unassigned storage" }));
  expect(screen.getByText("Showing 1 of 1 matching pantry lots")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start stocktake in fridge" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Start whole-pantry stocktake" }));
  expect(onStartStocktake.mock.calls.at(-1)).toEqual([]);
  expect(screen.getByRole("button", { name: "View product details for Pantry item 1" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Clear pantry filters" }));
  expect(screen.getByText("Showing 4 of 4 matching pantry lots")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Show pantry from all storage locations" }).props.accessibilityState.selected).toBe(true);

  fireEvent.press(fridge());
  view.rerender(<KitchenScreen {...kitchenProps({ pantry: pantry.map((item) => ({
    ...item, location: item.location === "fridge" ? "freezer" : item.location,
  })), onStockAction, onRelocateLot })} />);
  expect(screen.getByText("Showing 4 of 4 matching pantry lots")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show pantry stored in fridge" })).toBeNull();
  expect(onStockAction).not.toHaveBeenCalled();
  expect(onRelocateLot).not.toHaveBeenCalled();
});

test("Kitchen resets pagination when a selected location disappears after refresh", () => {
  const pantry = Array.from({ length: 10 }, (_, index) => ({
    ...pantryItem(index + 1), location: index < 6 ? "fridge" : "freezer",
  }));
  const view = render(<KitchenScreen {...kitchenProps({ pantry })} />);

  fireEvent.press(screen.getByRole("button", { name: "Show pantry stored in fridge" }));
  expect(screen.getByText("Showing 5 of 6 matching pantry lots")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Show more pantry lots (1 remaining)" }));
  expect(screen.getByText("Showing 6 of 6 matching pantry lots")).toBeTruthy();

  view.rerender(<KitchenScreen {...kitchenProps({ pantry: pantry.map((item) => ({ ...item, location: "freezer" })) })} />);
  expect(screen.getByText("Showing 5 of 10 matching pantry lots")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Show pantry from all storage locations" }).props.accessibilityState.selected).toBe(true);
  expect(screen.queryByRole("button", { name: "Show pantry stored in fridge" })).toBeNull();
});

test("Kitchen shows location-specific attention counts without changing stock", () => {
  const pantry = [
    { ...pantryItem(1), location: "Fridge", freshnessAssessment: { assessment: "spoiled" as const, assessedAt: "2026-12-12T11:00:00Z" } },
    { ...pantryItem(2), location: "fridge", freshnessAssessment: { assessment: "use_soon" as const, assessedAt: "2026-12-12T11:00:00Z" } },
    { ...pantryItem(3), location: "fridge" },
    { ...pantryItem(4), location: null, freshnessAssessment: { assessment: "use_soon" as const, assessedAt: "2026-12-12T11:00:00Z" } },
    { ...pantryItem(5), location: "freezer" },
  ];
  const onStockAction = jest.fn();
  render(<KitchenScreen {...kitchenProps({ pantry, onStockAction })} />);

  expect(screen.getByText("3 of 5 pantry lots need attention")).toBeTruthy();
  expect(screen.getAllByText("Needs attention · 1")).toHaveLength(3);
  expect(screen.getByRole("button", { name: "Show pantry stored in Fridge" }).props.accessibilityHint)
    .toBe("1 lot here, 1 needing attention");
  expect(screen.getByRole("button", { name: "Show pantry stored in fridge" }).props.accessibilityHint)
    .toBe("2 lots here, 1 needing attention");
  expect(screen.getByRole("button", { name: "Show pantry with unassigned storage" }).props.accessibilityHint)
    .toBe("1 lot here, 1 needing attention");
  expect(screen.getByRole("button", { name: "Show pantry stored in freezer" }).props.accessibilityHint)
    .toBe("1 lot here, 0 needing attention");

  fireEvent.press(screen.getByRole("button", { name: "Show pantry stored in fridge" }));
  fireEvent.press(screen.getByRole("button", { name: "Show pantry lots needing attention" }));
  expect(screen.getByText("Showing 1 of 1 matching pantry lots")).toBeTruthy();
  expect(onStockAction).not.toHaveBeenCalled();
});

test("Kitchen attention shortcuts show exact-location urgent lots and clear unrelated filters", () => {
  const pantry = [
    { ...pantryItem(1), location: "Fridge", freshnessAssessment: { assessment: "spoiled" as const, assessedAt: "2026-12-12T11:00:00Z" } },
    { ...pantryItem(2), location: "fridge", freshnessAssessment: { assessment: "use_soon" as const, assessedAt: "2026-12-12T11:00:00Z" } },
    { ...pantryItem(3), location: "fridge" },
    { ...pantryItem(4), location: null, freshnessAssessment: { assessment: "use_soon" as const, assessedAt: "2026-12-12T11:00:00Z" } },
    { ...pantryItem(5), location: "freezer", productId: "product-1" },
  ];
  const onStockAction = jest.fn();
  const view = render(<KitchenScreen {...kitchenProps({ pantry, onStockAction })} />);

  expect(screen.queryByRole("button", { name: "Review pantry attention in freezer" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Show lots for Pantry item 1" }));
  expect(screen.getByRole("button", { name: "Show lots for Pantry item 1" }).props.accessibilityState.selected).toBe(true);
  fireEvent.changeText(screen.getByLabelText("Search pantry by product or store"), "Pantry item 5");
  fireEvent.press(screen.getByRole("button", { name: "Review pantry attention in Fridge" }));
  expect(screen.getByLabelText("Search pantry by product or store").props.value).toBe("");
  expect(screen.getByRole("button", { name: "Show lots for Pantry item 1" }).props.accessibilityState.selected).toBe(false);
  expect(screen.getByRole("button", { name: "Show pantry lots needing attention" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getByRole("button", { name: "Show pantry stored in Fridge" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getByText("Showing 1 of 1 matching pantry lots")).toBeTruthy();
  expect(screen.getByRole("button", { name: "View product details for Pantry item 1" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Review pantry attention in fridge" }));
  expect(screen.getByRole("button", { name: "Show pantry stored in fridge" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getByRole("button", { name: "View product details for Pantry item 2" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "View product details for Pantry item 1" })).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Review pantry attention in unassigned storage" }));
  expect(screen.getByRole("button", { name: "Show pantry with unassigned storage" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getByRole("button", { name: "View product details for Pantry item 4" })).toBeTruthy();

  view.rerender(<KitchenScreen {...kitchenProps({ pantry: pantry.map((item) => item.location === null
    ? { ...item, freshnessAssessment: undefined }
    : item), onStockAction })} />);
  expect(screen.queryByRole("button", { name: "Review pantry attention in unassigned storage" })).toBeNull();
  expect(screen.getByText("No pantry lots match these filters.")).toBeTruthy();
  expect(onStockAction).not.toHaveBeenCalled();
});

test("Kitchen attention shortcut resets pagination without modifying lots", () => {
  const pantry = Array.from({ length: 7 }, (_, index) => ({
    ...pantryItem(index + 1),
    location: "Fridge",
    freshnessAssessment: { assessment: "spoiled" as const, assessedAt: "2026-12-12T11:00:00Z" },
  }));
  const onStockAction = jest.fn();
  render(<KitchenScreen {...kitchenProps({ pantry, onStockAction })} />);
  fireEvent.press(screen.getByRole("button", { name: "Show more pantry lots (2 remaining)" }));
  expect(screen.getByText("Showing 7 of 7 matching pantry lots")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Review pantry attention in Fridge" }));
  expect(screen.getByText("Showing 5 of 7 matching pantry lots")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Review pantry attention in Fridge" }).props.accessibilityState.selected).toBe(true);
  expect(onStockAction).not.toHaveBeenCalled();
});

test("Kitchen shows active stocktake scope and prevents starting a conflicting stocktake", () => {
  const pantry = [
    { ...pantryItem(1), location: "Fridge" },
    { ...pantryItem(2), location: "freezer" },
  ];
  const onStartStocktake = jest.fn();
  const onResumeStocktake = jest.fn();
  const props = kitchenProps({
    pantry,
    stocktake: { ...openStocktake(), locationScope: "Fridge" },
    onStartStocktake,
    onResumeStocktake,
  });
  const view = render(<KitchenScreen {...props} />);

  expect(screen.getByText("Stocktake in progress")).toBeTruthy();
  expect(screen.getByText("Scope · Fridge")).toBeTruthy();
  expect(screen.getByText("0 of 1 reviewed")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Show pantry stored in freezer" }));
  expect(screen.queryByRole("button", { name: "Start stocktake in freezer" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Start whole-pantry stocktake" })).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Resume stocktake" }));
  expect(onResumeStocktake).toHaveBeenCalledTimes(1);
  expect(onStartStocktake).not.toHaveBeenCalled();

  view.rerender(<KitchenScreen {...props} stocktake={openStocktake()} />);
  expect(screen.getByText("Scope · Whole pantry")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start stocktake in freezer" })).toBeNull();
});

test("kitchen expiry priority and attention filters compose without stock changes", () => {
  const pantry = Array.from({ length: 7 }, (_, index) => pantryItem(index + 1));
  pantry[1] = { ...pantry[1], effectiveExpiry: { date: "2099-12-11", basis: ["printed_expiry"] } };
  pantry[5] = { ...pantry[5], effectiveExpiry: { date: "2099-12-10", basis: ["printed_expiry"] } };
  pantry[2] = { ...pantry[2], freshnessAssessment: { assessment: "use_soon", assessedAt: "2026-12-12T11:00:00Z" } };
  pantry[4] = { ...pantry[4], freshnessAssessment: { assessment: "spoiled", assessedAt: "2026-12-12T11:00:00Z" } };
  const onStockAction = jest.fn();
  render(<KitchenScreen {...kitchenProps({ pantry, onStockAction })} />);

  fireEvent.press(screen.getByRole("button", { name: "Sort pantry by soonest expiry" }));
  expect(screen.getByRole("button", { name: "Sort pantry by soonest expiry" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getAllByRole("button", { name: /View product details for/ })[0].props.accessibilityLabel)
    .toBe("View product details for Pantry item 6");
  fireEvent.press(screen.getByRole("button", { name: "Show pantry lots needing attention" }));
  expect(screen.getByRole("button", { name: "Show pantry lots needing attention" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getByText("Showing 2 of 2 matching pantry lots")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "View product details for Pantry item 6" })).toBeNull();
  fireEvent.changeText(screen.getByLabelText("Search pantry by product or store"), "Pantry item 5");
  expect(screen.getByText("Showing 1 of 1 matching pantry lots")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Clear pantry filters" }));
  expect(screen.getByRole("button", { name: "Sort pantry by soonest expiry" }).props.accessibilityState.selected).toBe(false);
  expect(screen.getByRole("button", { name: "Show pantry lots needing attention" }).props.accessibilityState.selected).toBe(false);
  expect(screen.getByText("Showing 5 of 7 matching pantry lots")).toBeTruthy();
  expect(onStockAction).not.toHaveBeenCalled();
});

test("kitchen lets a freshness check include a note and shows the previous note", () => {
  const pantry = [{ ...pantryItem(1), freshnessAssessment: {
    assessment: "fresh" as const,
    note: "Checked yesterday",
    assessedAt: "2026-12-11T09:00:00Z",
  } }];
  const onAssessFreshness = jest.fn();
  const onStockAction = jest.fn();
  render(<KitchenScreen {...kitchenProps({ pantry, onAssessFreshness, onStockAction })} />);

  expect(screen.getByText("Freshness note · Checked yesterday")).toBeTruthy();
  const field = screen.getByLabelText("Freshness note for Pantry item 1");
  expect(field.props.maxLength).toBe(500);
  fireEvent.changeText(field, "  Smells slightly sour  ");
  fireEvent.press(screen.getByRole("button", { name: "Mark Pantry item 1 to use soon" }));
  expect(onAssessFreshness).toHaveBeenLastCalledWith(pantry[0], "use_soon", "Smells slightly sour");
  fireEvent.changeText(field, "   ");
  fireEvent.press(screen.getByRole("button", { name: "Mark Pantry item 1 as fresh" }));
  expect(onAssessFreshness).toHaveBeenLastCalledWith(pantry[0], "fresh", undefined);
  expect(onStockAction).not.toHaveBeenCalled();
});

test("kitchen shows local-calendar expiry proximity and a whole-pantry attention count", () => {
  const now = new Date();
  const localDate = (offset: number) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  const pantry = [
    { ...pantryItem(1), effectiveExpiry: { date: localDate(0), basis: ["printed_expiry" as const] } },
    { ...pantryItem(2), effectiveExpiry: { date: localDate(1), basis: ["printed_expiry" as const] } },
  ];
  const onStockAction = jest.fn();
  render(<KitchenScreen {...kitchenProps({ pantry, onStockAction })} />);

  expect(screen.getByText("2 of 2 pantry lots need attention")).toBeTruthy();
  expect(screen.getByText("Date is today")).toBeTruthy();
  expect(screen.getByText("Date is tomorrow")).toBeTruthy();
  expect(onStockAction).not.toHaveBeenCalled();
});

test("kitchen opens movement history for the selected lot without changing stock", () => {
  const lot = pantryItem(1);
  const onShowLotHistory = jest.fn();
  const onStockAction = jest.fn();
  render(<KitchenScreen {...kitchenProps({ pantry: [lot], onShowLotHistory, onStockAction })} />);

  fireEvent.press(screen.getByRole("button", { name: "View movements for Pantry item 1 lot" }));
  expect(onShowLotHistory).toHaveBeenCalledWith(lot);
  expect(onStockAction).not.toHaveBeenCalled();
});

test("kitchen refreshes its attention count when the app resumes after midnight", () => {
  // Keep React Native's timers real. Only the calendar clock needs to advance.
  jest.useFakeTimers({
    now: new Date("2027-01-01T22:58:00Z"),
    doNotFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "requestAnimationFrame", "cancelAnimationFrame", "queueMicrotask", "nextTick", "performance"],
  });
  const listenerSpy = jest.spyOn(AppState, "addEventListener");
  let mounted: ReturnType<typeof render> | undefined;
  try {
    const pantry = [{ ...pantryItem(1), effectiveExpiry: {
      date: "2027-01-09", basis: ["printed_expiry" as const],
    } }];
    mounted = render(<KitchenScreen {...kitchenProps({ pantry })} />);
    expect(screen.getByText("0 of 1 pantry lots need attention")).toBeTruthy();
    const onChange = listenerSpy.mock.calls.find(([event]) => event === "change")?.[1];
    expect(onChange).toBeDefined();
    jest.setSystemTime(new Date("2027-01-01T23:01:00Z"));
    act(() => { onChange?.("active"); });
    expect(screen.getByText("1 of 1 pantry lots need attention")).toBeTruthy();
  } finally {
    mounted?.unmount();
    // React Native's Jest AppState mock is already a jest.fn. mockRestore()
    // resets that mock's implementation, so preserve its subscription factory.
    listenerSpy.mockClear();
    jest.useRealTimers();
  }
});

test("kitchen quick fractions consume a portion of the selected lot's remaining amount", () => {
  const lot = { ...pantryItem(1), acquired: 12, remaining: 12 };
  const onStockAction = jest.fn();
  const props = kitchenProps({ pantry: [lot], onStockAction });
  const view = render(<KitchenScreen {...props} />);

  expect(screen.getByText("Quick use fractions are based on this lot’s remaining quantity.")).toBeTruthy();
  expect(screen.getByText("¼ · 3×")).toBeTruthy();
  expect(screen.getByText("⅓ · 4×")).toBeTruthy();
  expect(screen.getByText("½ · 6×")).toBeTruthy();
  expect(screen.getByText("All · 12×")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Use one quarter of remaining Pantry item 1, 3× from this lot" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: /^Use one quarter of remaining Pantry item 1,/ }));
  fireEvent.press(screen.getByRole("button", { name: /^Use one half of remaining Pantry item 1,/ }));
  fireEvent.press(screen.getByRole("button", { name: /^Use one third of remaining Pantry item 1,/ }));
  fireEvent.press(screen.getByRole("button", { name: /^Use all of Pantry item 1,/ }));
  expect(onStockAction.mock.calls).toEqual([
    [lot, "consume", 3, { reason: undefined, approximate: true }],
    [lot, "consume", 6, { reason: undefined, approximate: true }],
    [lot, "consume", 4, { reason: undefined, approximate: true }],
    [lot, "consume", 12, { reason: undefined, approximate: false }],
  ]);

  view.rerender(<KitchenScreen {...props} busy />);
  expect(screen.getByRole("button", { name: /^Use one quarter of remaining Pantry item 1,/ })).toBeDisabled();
  expect(screen.getByRole("button", { name: /^Use one half of remaining Pantry item 1,/ })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: /^Use one quarter of remaining Pantry item 1,/ }));
  expect(onStockAction).toHaveBeenCalledTimes(4);
});

test("kitchen quick-use previews distinguish rounded and very small lot amounts", () => {
  const pantry = [
    { ...pantryItem(1), remaining: 1 },
    { ...pantryItem(2), remaining: 0.001, unit: "g" as const },
  ];
  render(<KitchenScreen {...kitchenProps({ pantry })} />);

  expect(screen.getByText("⅓ · ≈0.33×")).toBeTruthy();
  expect(screen.getByText("½ · 0.5×")).toBeTruthy();
  expect(screen.getByText("All · 1×")).toBeTruthy();
  expect(screen.getByText("¼ · <0.01 g")).toBeTruthy();
  expect(screen.getByText("All · <0.01 g")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Use one third of remaining Pantry item 1, ≈0.33× from this lot" })).toBeTruthy();
});

test("kitchen exact use validates decimal input and current lot balance before dispatch", () => {
  const lot = { ...pantryItem(1), acquired: 5, remaining: 5 };
  const onStockAction = jest.fn();
  const props = kitchenProps({ pantry: [lot], onStockAction });
  const view = render(<KitchenScreen {...props} />);
  const useAmount = screen.getByLabelText("Amount to use from Pantry item 1");
  const submit = screen.getByRole("button", { name: "Use exact amount from Pantry item 1" });
  expect(submit).toBeDisabled();

  fireEvent.changeText(useAmount, "0");
  expect(screen.getByText("Enter an amount greater than zero and no more than this lot has remaining.")).toBeTruthy();
  expect(submit).toBeDisabled();
  fireEvent.changeText(useAmount, "2,5");
  expect(submit).toBeEnabled();
  fireEvent.press(submit);
  expect(onStockAction).toHaveBeenLastCalledWith(lot, "consume", 2.5, { reason: undefined, approximate: false });

  view.rerender(<KitchenScreen {...props} pantry={[{ ...lot, remaining: 2 }]} />);
  expect(submit).toBeDisabled();
  fireEvent.changeText(useAmount, ".5");
  expect(submit).toBeEnabled();
  fireEvent.press(submit);
  expect(onStockAction).toHaveBeenCalledTimes(2);
  expect(onStockAction).toHaveBeenLastCalledWith({ ...lot, remaining: 2 }, "consume", 0.5, { reason: undefined, approximate: false });

  view.rerender(<KitchenScreen {...props} busy />);
  expect(submit).toBeDisabled();
});

test("kitchen records selected reasons and distinguishes approximate fractions from exact use and discards", () => {
  const lot = { ...pantryItem(1), acquired: 8, remaining: 8 };
  const onStockAction = jest.fn();
  render(<KitchenScreen {...kitchenProps({ pantry: [lot], onStockAction })} />);

  fireEvent.press(screen.getByRole("button", { name: "Choose use reason for Pantry item 1" }));
  expect(screen.getByText("Use reason · Direct use")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Choose use reason for Pantry item 1" }));
  expect(screen.getByText("Use reason · Cooking")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: /^Use one quarter of remaining Pantry item 1,/ }));
  expect(onStockAction).toHaveBeenLastCalledWith(lot, "consume", 2, { reason: "cooking", approximate: true });

  fireEvent.press(screen.getByRole("button", { name: /^Use all of Pantry item 1,/ }));
  expect(onStockAction).toHaveBeenLastCalledWith(lot, "consume", 8, { reason: "cooking", approximate: false });

  fireEvent.press(screen.getByRole("button", { name: "Choose discard reason for Pantry item 1" }));
  expect(screen.getByText("Discard reason · Spoilage")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Discard all of Pantry item 1" }));
  expect(onStockAction).toHaveBeenLastCalledWith(lot, "discard", 8, { reason: "spoilage", approximate: false });
});

test("history renders its empty sections and navigates back", () => {
  const onBack = jest.fn();
  render(
    <HistoryScreen
      matchingMetrics={null}
      purchases={[]}
      prices={[]}
      movements={[]}
      onBack={onBack}
    />,
  );

  expect(screen.getByRole("header", { name: "History" })).toBeTruthy();
  expect(screen.getByText("Purchases")).toBeTruthy();
  expect(screen.getByText("Paid prices")).toBeTruthy();
  expect(screen.getByText("Movements")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("history shows supported unit prices without inventing package sizes or changing original prices", () => {
  const paid = (minor: number) => ({ minor, currency: "EUR" as const });
  const price = (id: string, basis: PriceHistoryItem["basis"]): PriceHistoryItem => ({
    id, purchaseLineId: `line-${id}`, productId: `product-${id}`,
    displayName: `Product ${id}`, rawText: `Receipt ${id}`, storeName: "Local store",
    observedAt: "2026-12-01T12:00:00Z", paidMinor: basis.paid.minor, currency: "EUR", basis,
  });
  const prices = [
    price("mass", { kind: "mass", paid: paid(250), quantity: { value: 500, unit: "g" } }),
    price("volume", { kind: "volume", paid: paid(300), quantity: { value: 750, unit: "ml" } }),
    price("piece", { kind: "piece", paid: paid(100), pieces: 3 }),
    price("package", { kind: "package", paid: paid(499), packages: 2 }),
    price("line", { kind: "line", paid: paid(199) }),
  ];
  const props = { matchingMetrics: null, purchases: [], movements: [], onBack: jest.fn() };
  const view = render(<HistoryScreen {...props} prices={prices} />);

  expect(screen.getByText(/Unit price from recorded basis · 5,00.*€ \/ kg/)).toBeTruthy();
  expect(screen.getByText(/Unit price from recorded basis · 4,00.*€ \/ l/)).toBeTruthy();
  expect(screen.getByText(/Unit price from recorded basis · ≈0,33.*€ \/ piece/)).toBeTruthy();
  expect(screen.getByText("Basis · 500 g")).toBeTruthy();
  expect(screen.getByText("Basis · 750 ml")).toBeTruthy();
  expect(screen.getByText("Basis · 3 pieces")).toBeTruthy();
  expect(screen.getByText("Basis · 2 packages")).toBeTruthy();
  expect(screen.getByText("Basis · receipt line")).toBeTruthy();
  expect(screen.getByText(/4,99.*€/)).toBeTruthy();
  expect(screen.getByText(/1,99.*€/)).toBeTruthy();
  expect(screen.queryAllByText(/Unit price from recorded basis/)).toHaveLength(3);
  expect(screen.queryAllByText(/Earlier with matching store name/)).toHaveLength(0);

  view.rerender(<HistoryScreen {...props} prices={[]} />);
  expect(screen.getByText("Paid prices")).toBeTruthy();
  expect(screen.queryAllByText(/Unit price from recorded basis/)).toHaveLength(0);
});

test("history compares only strictly earlier compatible prices for the same saved product and store label", () => {
  const price = (id: string, minor: number, value: number, unit: "g" | "kg", observedAt: string, storeName = "Market A", productId = "product-milk"): PriceHistoryItem => ({
    id, purchaseLineId: `line-${id}`, productId, displayName: "Milk", rawText: `MILK ${id}`,
    storeName, observedAt, paidMinor: minor, currency: "EUR",
    basis: { kind: "mass", paid: { minor, currency: "EUR" }, quantity: { value, unit } },
  });
  const prices = [
    price("current", 250, 500, "g", "2026-12-01T10:00:00Z"),
    price("other-store", 100, 250, "g", "2026-11-20T10:00:00Z", "Market B"),
    price("old", 400, 1, "kg", "2026-11-01T10:00:00Z"),
    price("other-product", 100, 500, "g", "2026-10-01T10:00:00Z", "Market A", "product-other"),
  ];
  render(<HistoryScreen matchingMetrics={null} purchases={[]} prices={prices} movements={[]} onBack={jest.fn()} />);

  expect(screen.getByText(/Earlier with matching store name · 2026-11-01.*4,00.*€ \/ kg.*\+25,0%/)).toBeTruthy();
  expect(screen.queryAllByText(/Earlier with matching store name/)).toHaveLength(1);
  expect(screen.getAllByText("Basis · 500 g")).toHaveLength(2);
  expect(screen.getByText("Basis · 1 kg")).toBeTruthy();
  expect(screen.getByText(/Unit price from recorded basis · 5,00.*€ \/ kg/)).toBeTruthy();
});

test("history filters only the loaded paid prices by product, store and original receipt text", () => {
  const price = (id: string, displayName: string, storeName: string, rawText: string): PriceHistoryItem => ({
    id, purchaseLineId: `line-${id}`, productId: `product-${id}`, displayName, storeName, rawText,
    observedAt: "2026-12-01T10:00:00Z", paidMinor: 100, currency: "EUR",
    basis: { kind: "line", paid: { minor: 100, currency: "EUR" } },
  });
  const prices = [
    price("milk", "Milk", "Market A", "WHOLE MILK"),
    price("apples", "Apples", "Market B", "FRUIT"),
    price("bread", "Bread", "Market B", "BAGUETTE"),
  ];
  const movement: MovementItem = {
    id: "movement", operationId: "operation-movement", kind: "consume", lotId: "lot-milk",
    productId: "product-milk", displayName: "Stock movement", quantity: 1, unit: "piece", occurredAt: "2026-12-01T10:00:00Z",
  };
  render(<HistoryScreen matchingMetrics={null} purchases={[]} prices={prices} movements={[movement]} onBack={jest.fn()} />);

  const search = screen.getByLabelText("Search loaded paid prices");
  expect(screen.getByText("3 of 3 loaded paid prices shown. Older prices may be outside the latest 200.")).toBeTruthy();
  fireEvent.changeText(search, "MARKET B");
  expect(screen.getByText("2 of 3 loaded paid prices shown. Older prices may be outside the latest 200.")).toBeTruthy();
  expect(screen.queryByText("Milk")).toBeNull();
  expect(screen.getByText("Apples")).toBeTruthy();
  expect(screen.getByText("Bread")).toBeTruthy();
  expect(screen.getByText("consume · Stock movement")).toBeTruthy();

  fireEvent.changeText(search, "baguette");
  expect(screen.getByText("1 of 3 loaded paid prices shown. Older prices may be outside the latest 200.")).toBeTruthy();
  expect(screen.queryByText("Apples")).toBeNull();
  expect(screen.getByText("Bread")).toBeTruthy();

  fireEvent.changeText(search, "no-match");
  expect(screen.getByText("No loaded paid prices match this search.")).toBeTruthy();
  expect(screen.queryByText("Bread")).toBeNull();
  expect(screen.getByText("Purchases")).toBeTruthy();
  expect(screen.getByText("Movements")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Clear price search" }));
  expect(screen.getByText("3 of 3 loaded paid prices shown. Older prices may be outside the latest 200.")).toBeTruthy();
  expect(screen.getByText("Milk")).toBeTruthy();
  expect(screen.queryByText("No loaded paid prices match this search.")).toBeNull();
});

test("history can load older paid prices without clearing the active search or movements", () => {
  const onLoadOlderPrices = jest.fn();
  const price: PriceHistoryItem = {
    id: "price-milk", purchaseLineId: "line-milk", productId: "milk",
    displayName: "Milk", storeName: "Market", rawText: "MILK",
    observedAt: "2026-12-01T10:00:00Z", paidMinor: 100, currency: "EUR",
    basis: { kind: "line", paid: { minor: 100, currency: "EUR" } },
  };
  const movement: MovementItem = {
    id: "movement", operationId: "operation-movement", kind: "consume", lotId: "lot-milk",
    productId: "milk", displayName: "Milk movement", quantity: 1, unit: "piece", occurredAt: "2026-12-01T10:00:00Z",
  };
  const props = {
    matchingMetrics: null, purchases: [], prices: [price], movements: [movement],
    onBack: jest.fn(), onLoadOlderPrices, olderPricesAvailable: true,
  };
  const view = render(<HistoryScreen {...props} />);
  fireEvent.changeText(screen.getByLabelText("Search loaded paid prices"), "unmatched");
  expect(screen.getByText("No loaded paid prices match this search.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Load older paid prices" }));
  expect(onLoadOlderPrices).toHaveBeenCalledTimes(1);
  expect(screen.getByText("consume · Milk movement")).toBeTruthy();

  view.rerender(<HistoryScreen {...props} olderPricesLoading olderPricesError="Network offline" />);
  expect(screen.getByText("Loading older paid prices…")).toBeTruthy();
  expect(screen.getByText("Could not load older paid prices: Network offline")).toBeTruthy();
  expect(screen.getByText("No loaded paid prices match this search.")).toBeTruthy();

  view.rerender(<HistoryScreen {...props} olderPricesAvailable={false} olderPricesLoading={false} olderPricesError={null} />);
  expect(screen.queryByRole("button", { name: "Load older paid prices" })).toBeNull();
});

test("history purchases support older pages, loading feedback, and retry without changing movements", () => {
  const onLoadOlderPurchases = jest.fn();
  const onRetryInitialPurchases = jest.fn();
  const recent = {
    id: "purchase-recent", receiptDraftId: "draft-recent", storeName: "Market",
    purchasedAt: "2026-12-15T10:00:00Z", printedTotalMinor: 240, lineCount: 1,
  };
  const older = { ...recent, id: "purchase-older", receiptDraftId: "draft-older", purchasedAt: "2026-11-15T10:00:00Z" };
  const movement: MovementItem = {
    id: "movement-recent", operationId: "operation-recent", kind: "consume", lotId: "lot-recent",
    productId: "product-recent", displayName: "Flour", quantity: 1, unit: "piece", occurredAt: "2026-12-15T10:00:00Z",
  };
  const props = {
    matchingMetrics: null, purchases: [recent], prices: [], movements: [movement],
    onBack: jest.fn(), olderPurchasesAvailable: true, onLoadOlderPurchases, onRetryInitialPurchases,
  };
  const view = render(<HistoryScreen {...props} />);
  expect(screen.getByText("1 household purchase currently loaded.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Load older purchases" }));
  expect(onLoadOlderPurchases).toHaveBeenCalledTimes(1);

  view.rerender(<HistoryScreen {...props} olderPurchasesLoading olderPurchasesError="Offline" />);
  expect(screen.getByText("Loading older purchases…")).toBeTruthy();
  expect(screen.getByText("Could not load older purchases: Offline")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Load older purchases" })).toBeDisabled();
  expect(screen.getByText("consume · Flour")).toBeTruthy();

  view.rerender(<HistoryScreen {...props} purchases={[recent, older]} olderPurchasesAvailable={false}
    olderPurchasesLoading={false} olderPurchasesError={null} />);
  expect(screen.getByText("2 household purchases currently loaded.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Load older purchases" })).toBeNull();

  view.rerender(<HistoryScreen {...props} initialPurchasesError="No connection" initialPurchasesLoading />);
  expect(screen.getByText("Refreshing purchase history…")).toBeTruthy();
  expect(screen.getByText("Could not refresh purchase history: No connection")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Retry purchase history" }));
  expect(onRetryInitialPurchases).toHaveBeenCalledTimes(1);

  view.rerender(<HistoryScreen {...props} lotFocus={{ lotId: "lot-recent", displayName: "Flour" }} />);
  expect(screen.queryByRole("button", { name: "Load older purchases" })).toBeNull();
});

test("history purchases show purchase dates and filter only loaded stores and dates", () => {
  const first = {
    id: "purchase-center", receiptDraftId: "draft-center", storeName: "E-Center",
    purchasedAt: "2026-12-15T10:00:00Z", printedTotalMinor: 234, lineCount: 2,
  };
  const second = {
    ...first, id: "purchase-kaufland", receiptDraftId: "draft-kaufland",
    storeName: "Kaufland", purchasedAt: "2026-11-15T10:00:00Z",
  };
  const props = { matchingMetrics: null, purchases: [first, second], prices: [], movements: [],
    olderPurchasesAvailable: true, onLoadOlderPurchases: jest.fn(), onBack: jest.fn() };
  const view = render(<HistoryScreen {...props} />);
  expect(screen.getByText(/Purchased · 15\.12\.2026/)).toBeTruthy();
  expect(screen.getByText(/Purchased · 15\.11\.2026/)).toBeTruthy();
  const search = screen.getByLabelText("Search loaded household purchases");
  expect(screen.getByText("2 of 2 loaded household purchases shown. Filters cover loaded records only.")).toBeTruthy();

  fireEvent.changeText(search, "KAUFLAND");
  expect(screen.getByText("Kaufland")).toBeTruthy();
  expect(screen.queryByText("E-Center")).toBeNull();
  expect(screen.getByText("1 of 2 loaded household purchases shown. Filters cover loaded records only.")).toBeTruthy();

  view.rerender(<HistoryScreen {...props} purchases={[first, second, {
    ...second, id: "purchase-new-page", receiptDraftId: "draft-new-page",
  }]} />);
  expect(screen.getAllByText("Kaufland")).toHaveLength(2);
  expect(screen.getByText("2 of 3 loaded household purchases shown. Filters cover loaded records only.")).toBeTruthy();
  view.rerender(<HistoryScreen {...props} />);

  fireEvent.changeText(search, "2026-12-15");
  expect(screen.getByText("E-Center")).toBeTruthy();
  expect(screen.queryByText("Kaufland")).toBeNull();
  fireEvent.changeText(search, "missing");
  expect(screen.getByText("No loaded household purchases match this search. Older pages may contain matches.")).toBeTruthy();
  view.rerender(<HistoryScreen {...props} olderPurchasesAvailable={false} />);
  expect(screen.getByText("No loaded household purchases match this search.")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Clear purchase search" }));
  expect(screen.getByText("E-Center")).toBeTruthy();
  expect(screen.getByText("Kaufland")).toBeTruthy();
  view.rerender(<HistoryScreen {...props} lotFocus={{ lotId: "lot", displayName: "Milk" }} />);
  expect(screen.queryByLabelText("Search loaded household purchases")).toBeNull();
});

test("household history loads older movements and respects reversal flags across pages", () => {
  const onLoadOlderMovements = jest.fn();
  const recent: MovementItem = {
    id: "recent-consumption", operationId: "recent-operation", kind: "consume", lotId: "lot-flour",
    productId: "flour", displayName: "Fresh flour", quantity: 50, unit: "g",
    occurredAt: "2026-12-15T10:00:00Z",
  };
  const older: MovementItem = {
    ...recent, id: "old-consumption", operationId: "old-operation",
    displayName: "Old flour", occurredAt: "2026-11-15T10:00:00Z", isReversed: true,
  };
  const props = {
    matchingMetrics: null, purchases: [], prices: [], movements: [recent, older],
    onBack: jest.fn(), onLoadOlderMovements, olderMovementsAvailable: true,
    olderMovementsCount: 1, onAddReplacement: jest.fn(), linkedMovementIds: [],
  };
  const view = render(<HistoryScreen {...props} />);
  expect(screen.getByText("2 household movements currently loaded.")).toBeTruthy();
  expect(screen.getByText("1 older history movement loaded.")).toBeTruthy();
  expect(screen.getByText("consume · Old flour")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Add replacement for Fresh flour to Shopping" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add replacement for Old flour to Shopping" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Load older movements" }));
  expect(onLoadOlderMovements).toHaveBeenCalledTimes(1);

  view.rerender(<HistoryScreen {...props} olderMovementsLoading olderMovementsError="Offline" />);
  expect(screen.getByText("Loading older movements…")).toBeTruthy();
  expect(screen.getByText("Could not load older movements: Offline")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Load older movements" })).toBeDisabled();

  view.rerender(<HistoryScreen {...props} olderMovementsAvailable={false} olderMovementsError={null} />);
  expect(screen.queryByRole("button", { name: "Load older movements" })).toBeNull();
  expect(screen.getByText("consume · Old flour")).toBeTruthy();

  view.rerender(<HistoryScreen {...props} lotFocus={{ lotId: "lot-flour", displayName: "Flour" }} />);
  expect(screen.queryByRole("button", { name: "Load older movements" })).toBeNull();
});

test("household history filters loaded movements by product, action and location across pages", () => {
  const movement = (id: string, kind: string, displayName: string): MovementItem => ({
    id, kind, displayName, operationId: `operation-${id}`, lotId: `lot-${id}`,
    productId: `product-${id}`, quantity: 1, unit: "piece", occurredAt: "2026-12-01T10:00:00Z",
  });
  const movements = [
    movement("milk", "consume", "Milk"),
    movement("flour", "prepared_input", "Flour"),
    movement("yogurt", "discard", "Yogurt"),
    { ...movement("cream", "transfer", "Cream"), fromLocation: "fridge", toLocation: "freezer" },
  ];
  const onLoadOlderMovements = jest.fn();
  const props = {
    matchingMetrics: null, purchases: [], prices: [], movements, onBack: jest.fn(),
    olderMovementsAvailable: true, onLoadOlderMovements,
  };
  const view = render(<HistoryScreen {...props} />);
  const search = screen.getByLabelText("Search loaded household movements");
  expect(screen.getByText("4 of 4 loaded household movements shown. Filters cover loaded records only.")).toBeTruthy();

  fireEvent.changeText(search, "FLOUR");
  expect(screen.getByText("prepared_input · Flour")).toBeTruthy();
  expect(screen.queryByText("consume · Milk")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Used" }));
  expect(screen.getByText("1 of 4 loaded household movements shown. Filters cover loaded records only.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Discarded" }));
  expect(screen.getByText("No loaded household movements match these filters. Older pages may contain matches.")).toBeTruthy();
  view.rerender(<HistoryScreen {...props} olderMovementsAvailable={false} />);
  expect(screen.getByText("No loaded household movements match these filters.")).toBeTruthy();
  view.rerender(<HistoryScreen {...props} />);
  fireEvent.press(screen.getByRole("button", { name: "Clear movement search" }));
  expect(screen.getByText("discard · Yogurt")).toBeTruthy();
  expect(screen.queryByText("prepared_input · Flour")).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Other movements" }));
  fireEvent.changeText(search, "FREEZER");
  expect(screen.getByText("transfer · Cream")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Load older movements" }));
  expect(onLoadOlderMovements).toHaveBeenCalledTimes(1);

  view.rerender(<HistoryScreen {...props} movements={[
    ...movements, { ...movement("older", "transfer", "Older veggies"), toLocation: "freezer" },
  ]} />);
  expect(screen.getByText("2 of 5 loaded household movements shown. Filters cover loaded records only.")).toBeTruthy();
  expect(screen.getByText("transfer · Older veggies")).toBeTruthy();

  view.rerender(<HistoryScreen {...props} lotFocus={{ lotId: "lot-milk", displayName: "Milk" }} />);
  expect(screen.queryByLabelText("Search loaded household movements")).toBeNull();
  expect(screen.getByText("consume · Milk")).toBeTruthy();
});

test("history filters movement records by selected lot and can return to all history", () => {
  const movement = (id: string, lotId: string, kind: string): MovementItem => ({
    id, kind, lotId, operationId: `operation-${id}`, productId: "product-milk",
    displayName: "Milk", quantity: 1, unit: "piece", occurredAt: "2026-12-01T12:00:00Z",
  });
  const onShowAllHistory = jest.fn();
  const props = {
    matchingMetrics: null, purchases: [], prices: [],
    movements: [movement("first", "lot-first", "consume"), movement("second", "lot-second", "discard")],
    onBack: jest.fn(), onShowAllHistory,
  };
  const view = render(<HistoryScreen {...props} lotFocus={{ lotId: "lot-first", displayName: "Milk" }} />);

  expect(screen.getByText("Recent movements for Milk")).toBeTruthy();
  expect(screen.getByText(/1 movement for this lot in the loaded household history/)).toBeTruthy();
  expect(screen.getByText("consume · Milk")).toBeTruthy();
  expect(screen.queryByText("discard · Milk")).toBeNull();
  expect(screen.queryByText("Purchases")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Show all history" }));
  expect(onShowAllHistory).toHaveBeenCalledTimes(1);

  view.rerender(<HistoryScreen {...props} lotFocus={null} />);
  expect(screen.getByText("discard · Milk")).toBeTruthy();
  expect(screen.getByText("Purchases")).toBeTruthy();

  view.rerender(<HistoryScreen {...props} lotFocus={{ lotId: "missing-lot", displayName: "Milk" }} />);
  expect(screen.getByText("No movements for this lot in the loaded recent history.")).toBeTruthy();
});

test("history shows stock reason and approximation only when evidence exists", () => {
  const movements: MovementItem[] = [
    { id: "reason-1", operationId: "reason-op", kind: "consume", productId: "product-1", lotId: "lot-1",
      displayName: "Milk", quantity: 0.5, unit: "piece", occurredAt: "2026-12-01T10:00:00Z",
      reason: "cooking", approximate: true },
    { id: "reason-2", operationId: "legacy-op", kind: "discard", productId: "product-2", lotId: "lot-2",
      displayName: "Flour", quantity: 1, unit: "g", occurredAt: "2026-12-01T09:00:00Z" },
    { id: "reason-3", operationId: "meal-op", kind: "consume", productId: "product-3", lotId: "lot-3",
      displayName: "Prepared meal", quantity: 1, unit: "piece", occurredAt: "2026-12-01T11:00:00Z",
      reason: "prepared_dish_meal" },
    { id: "reason-4", operationId: "linked-op", kind: "consume", productId: "product-4", lotId: "lot-4",
      displayName: "Linked flour", quantity: 0.5, unit: "g", occurredAt: "2026-12-01T12:00:00Z",
      linkedPreparationId: "preparation-other" },
  ];
  render(<HistoryScreen matchingMetrics={null} purchases={[]} prices={[]} movements={movements} onBack={jest.fn()} />);
  expect(screen.getByText("Reason · Cooking")).toBeTruthy();
  expect(screen.getByText("Reason · Prepared dish meal")).toBeTruthy();
  expect(screen.getByText("Already linked to a preparation")).toBeTruthy();
  expect(screen.getByText("Approximate quantity")).toBeTruthy();
  expect(screen.queryByText("Reason · Unspecified")).toBeNull();
});

test("Kitchen lets users assign, change and clear a whole-lot storage location", () => {
  const lot = { ...pantryItem(1), location: "fridge" };
  const onRelocateLot = jest.fn();
  const view = render(<KitchenScreen {...kitchenProps({ pantry: [lot], onRelocateLot })} />);
  expect(screen.getByText("Stored in · fridge")).toBeTruthy();
  expect(screen.getByLabelText("Move Pantry item 1 to location").props.value).toBe("fridge");
  const move = () => screen.getByRole("button", { name: "Move entire Pantry item 1 lot to location" });
  expect(move()).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("Move Pantry item 1 to location"), "  freezer  ");
  expect(move()).not.toBeDisabled();
  fireEvent.press(move());
  expect(onRelocateLot).toHaveBeenLastCalledWith(lot, "freezer");
  fireEvent.changeText(screen.getByLabelText("Move Pantry item 1 to location"), "");
  fireEvent.press(move());
  expect(onRelocateLot).toHaveBeenLastCalledWith(lot, null);
  view.rerender(<KitchenScreen {...kitchenProps({ pantry: [lot], onRelocateLot, busy: true })} />);
  expect(move()).toBeDisabled();
});

test("History shows source and destination for transfers with unknown location evidence", () => {
  const movement: MovementItem = {
    id: "relocate-movement-01", operationId: "relocate-operation-01", kind: "transfer",
    lotId: "lot-1", productId: "product-1", displayName: "Milk",
    quantity: 3, unit: "piece", occurredAt: "2026-12-01T10:00:00Z",
    fromLocation: null, toLocation: "freezer",
  };
  render(<HistoryScreen matchingMetrics={null} purchases={[]} prices={[]}
    movements={[movement]} onBack={jest.fn()} />);
  expect(screen.getByText("Location · Unassigned → freezer")).toBeTruthy();
  expect(screen.queryByText("Approximate quantity")).toBeNull();
});

test("focused lot history pages older movements and distinguishes loading, errors, and complete ledger", () => {
  const movement = (id: string): MovementItem => ({
    id, kind: "consume", operationId: `operation-${id}`, lotId: "lot-a",
    productId: "milk", displayName: `Milk ${id}`, quantity: 1, unit: "piece", occurredAt: "2026-12-01T12:00:00Z",
  });
  const onLoadOlderLotMovements = jest.fn();
  const props = {
    matchingMetrics: null, purchases: [], prices: [], movements: [],
    lotFocus: { lotId: "lot-a", displayName: "Milk" }, onBack: jest.fn(),
    onLoadOlderLotMovements,
  };
  const view = render(<HistoryScreen {...props} focusedMovements={[]} focusedMovementsLoading />);
  expect(screen.getByText("Loading lot movements…")).toBeTruthy();
  expect(screen.queryByText("No recorded movements for this lot.")).toBeNull();

  view.rerender(<HistoryScreen {...props} focusedMovements={[movement("older")]} nextLotMovementCursor="older" />);
  expect(screen.getByText("consume · Milk older")).toBeTruthy();
  expect(screen.getByText("1 movement for this lot loaded from the lot ledger.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Load older lot movements" }));
  expect(onLoadOlderLotMovements).toHaveBeenCalledTimes(1);

  view.rerender(<HistoryScreen {...props} focusedMovements={[movement("older")]} focusedMovementsError="Offline" nextLotMovementCursor="older" />);
  expect(screen.getByText("Could not load lot movements: Offline")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Retry lot movement history" }));
  expect(onLoadOlderLotMovements).toHaveBeenCalledTimes(2);

  view.rerender(<HistoryScreen {...props} focusedMovements={[]} />);
  expect(screen.getByText("No recorded movements for this lot.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Load older lot movements" })).toBeNull();
});

test("history displays movement timestamps in the device's local date and time", () => {
  const occurredAt = "2026-12-01T10:00:00.000Z";
  render(<HistoryScreen
    matchingMetrics={null}
    purchases={[]}
    prices={[]}
    movements={[{
      id: "movement-time",
      operationId: "operation-movement-time",
      kind: "consume",
      lotId: "lot-milk",
      productId: "product-milk",
      displayName: "Milk",
      quantity: 1,
      unit: "piece",
      occurredAt,
    }]}
    onBack={jest.fn()}
  />);

  expect(screen.getByText(`Recorded · ${new Date(occurredAt).toLocaleString("de-DE")}`)).toBeTruthy();
});

test("history omits an invalid movement timestamp", () => {
  render(<HistoryScreen
    matchingMetrics={null}
    purchases={[]}
    prices={[]}
    movements={[{
      id: "movement-invalid-time",
      operationId: "operation-invalid-time",
      kind: "consume",
      lotId: "lot-milk",
      productId: "product-milk",
      displayName: "Milk",
      quantity: 1,
      unit: "piece",
      occurredAt: "invalid timestamp",
    }]}
    onBack={jest.fn()}
  />);

  expect(screen.queryByText(/Recorded ·/)).toBeNull();
  expect(screen.queryByText(/Invalid Date/)).toBeNull();
});

test("history offers durable replacement requests only for eligible unreversed movements", () => {
  const onAddReplacement = jest.fn();
  const movement = (id: string, kind: string): MovementItem => ({
    id, kind, operationId: `operation-${id}`, lotId: "lot-milk", productId: "product-milk",
    displayName: `Milk ${id}`, quantity: 2, unit: "piece", occurredAt: "2026-12-01T12:00:00Z",
  });
  const linked: ShoppingIntent = {
    id: "linked-shopping", productId: "product-milk", productName: "Milk linked",
    sourceMovementId: "linked", origin: { kind: "depletion_event" },
    quantity: { value: 2, unit: "piece" }, unit: "piece", quantityStatus: "exact",
    state: "active", resolution: null, createdByMemberId: "member-1", resolvedByMemberId: null,
    createdAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z", resolvedAt: null,
  };
  const props = {
    matchingMetrics: null, purchases: [], prices: [],
    movements: [movement("consume", "consume"), movement("discard", "discard"),
      movement("prepared", "prepared_input"), movement("linked", "consume"),
      movement("reversed", "consume"),
      { ...movement("undo", "reversal"), reversesMovementId: "reversed" },
      movement("purchase", "acquire")],
    shoppingIntents: [linked], onBack: jest.fn(), onAddReplacement,
  };
  const view = render(<HistoryScreen {...props} />);

  fireEvent.press(screen.getByRole("button", { name: "Add replacement for Milk consume to Shopping" }));
  fireEvent.press(screen.getByRole("button", { name: "Add replacement for Milk discard to Shopping" }));
  fireEvent.press(screen.getByRole("button", { name: "Add replacement for Milk prepared to Shopping" }));
  expect(onAddReplacement.mock.calls).toEqual([["consume"], ["discard"], ["prepared"]]);
  expect(screen.getByText("Replacement already requested from this movement")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add replacement for Milk reversed to Shopping" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add replacement for Milk purchase to Shopping" })).toBeNull();

  view.rerender(<HistoryScreen {...props} linkedMovementIds={null} />);
  expect(screen.queryByRole("button", { name: "Add replacement for Milk consume to Shopping" })).toBeNull();
  expect(screen.getByText("Checking existing replacement requests before offering new ones.")).toBeTruthy();

  const onRetryReplacementLinks = jest.fn();
  view.rerender(<HistoryScreen
    {...props}
    linkedMovementIds={null}
    replacementLinksError="Existing replacement requests could not be checked. Retry before adding replacements."
    onRetryReplacementLinks={onRetryReplacementLinks}
  />);
  expect(screen.queryByText("Checking existing replacement requests before offering new ones.")).toBeNull();
  expect(screen.getByText("Existing replacement requests could not be checked. Retry before adding replacements.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add replacement for Milk consume to Shopping" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Retry replacement check" }));
  expect(onRetryReplacementLinks).toHaveBeenCalledTimes(1);

  // A resolved intent still permanently claims its source movement.
  view.rerender(<HistoryScreen {...props} linkedMovementIds={["linked"]} shoppingIntents={[
    { ...linked, state: "resolved", resolution: "completed", resolvedAt: "2026-12-02T12:00:00Z" },
  ]} />);
  expect(screen.queryByRole("button", { name: "Add replacement for Milk linked to Shopping" })).toBeNull();
  expect(screen.getByText("Replacement already requested from this movement")).toBeTruthy();

  view.rerender(<HistoryScreen {...props} busy message="Replacement request added to Shopping" error="Example retry error" />);
  const disabled = screen.getByRole("button", { name: "Add replacement for Milk consume to Shopping" });
  expect(disabled.props.accessibilityState?.disabled ?? disabled.props.disabled).toBe(true);
  expect(screen.getByText("Replacement request added to Shopping")).toBeTruthy();
  expect(screen.getByText("Example retry error")).toBeTruthy();
});

test("history preserves matching metrics and each history row type", () => {
  render(
    <View style={{ width: 320 }}>
      <HistoryScreen
      statistics={{
        spending: {
          currency: "EUR",
          purchaseCount: 2,
          confirmedLineCount: 5,
          receiptTotalMinor: 4200,
          confirmedLineTotalMinor: 3900,
          receiptLineDifferenceMinor: 300,
        },
        foodUse: [
          { unit: "g", quantity: 350, movementCount: 2 },
          { unit: "piece", quantity: 1, movementCount: 1 },
        ],
        waste: [{ unit: "ml", quantity: 125, movementCount: 1 }],
        availableNutrition: {
          lotCount: 3,
          completeLotCount: 2,
          estimatedLotCount: 1,
          status: "incomplete",
          nutrients: [
            { key: "energyKcal", unit: "kcal", value: null, knownValue: 500, status: "incomplete" },
            { key: "proteinG", unit: "g", value: 20, knownValue: 20, status: "exact" },
            { key: "fatG", unit: "g", value: 12, knownValue: 12, status: "estimated" },
            { key: "carbohydrateG", unit: "g", value: null, knownValue: 0, status: "incomplete" },
          ],
        },
        meals: {
          household: [{ unit: "piece", quantity: 1.5, mealCount: 2 }],
          members: [{
            memberId: "member:history-current",
            quantities: [{ unit: "piece", quantity: 1, mealCount: 1 }],
          }],
        },
        mealCost: {
          household: {
            currency: "EUR",
            mealCount: 2,
            completeMealCount: 1,
            status: "incomplete",
            knownMinor: 325,
            totalMinor: null,
          },
          members: [{
            memberId: "member:history-current",
            currency: "EUR",
            mealCount: 1,
            completeMealCount: 1,
            status: "exact",
            knownMinor: 175,
            totalMinor: 175,
          }],
        },
        nutrition: {
          household: {
            mealCount: 2,
            completeMealCount: 1,
            estimatedMealCount: 1,
            status: "incomplete",
            nutrients: [
              { key: "energyKcal", unit: "kcal", value: null, knownValue: 420, status: "incomplete" },
              { key: "proteinG", unit: "g", value: null, knownValue: 0, status: "incomplete" },
              { key: "fatG", unit: "g", value: 14, knownValue: 14, status: "estimated" },
            ],
          },
          members: [{
            memberId: "member:history-current",
            mealCount: 1,
            completeMealCount: 1,
            estimatedMealCount: 0,
            status: "exact",
            nutrients: [
              { key: "energyKcal", unit: "kcal", value: 210, knownValue: 210, status: "exact" },
              { key: "proteinG", unit: "g", value: 8, knownValue: 8, status: "exact" },
            ],
          }],
        },
      }}
      currentMemberId="member:history-current"
      matchingMetrics={{
        sessions: 4,
        eligibleStockLines: 5,
        repeatAliasEligible: 3,
        repeatAliasHits: 2,
        repeatAliasHitRate: 2 / 3,
        automaticPreselections: 2,
        wrongPreselections: 1,
        falsePreselectionRate: 0.5,
        corrections: 1,
        lineAmountEdits: 2,
        printedTotalEdits: 1,
        confirmationActions: 2,
        partialConfirmationActions: 1,
        finalConfirmationActions: 1,
        recoveryPhotos: 1,
        barcodeScans: 2,
        externalSearches: 3,
        trackedInterventions: 17,
        medianTrackedInterventionsPerReceipt: 4.5,
        reviewControlPresses: 14,
        medianReviewControlPressesPerReceipt: 3.5,
        reviewTextEntryCharacters: 19,
        manualQueryCharacters: 12,
        completedReviews: 2,
        averageReviewDurationMs: 2500,
        averageIntakeToReviewReadyMs: 6500,
        averageIntakeToConfirmationMs: 9000,
        retailerCohorts: {
          first: {
            sessions: 1,
            eligibleStockLines: 2,
            repeatAliasEligible: 0,
            repeatAliasHits: 0,
            repeatAliasHitRate: null,
            automaticPreselections: 0,
            wrongPreselections: 0,
            falsePreselectionRate: null,
            corrections: 1,
            lineAmountEdits: 1,
            printedTotalEdits: 1,
            confirmationActions: 1,
            partialConfirmationActions: 1,
            finalConfirmationActions: 0,
            recoveryPhotos: 1,
            barcodeScans: 1,
            externalSearches: 2,
            trackedInterventions: 8,
            medianTrackedInterventionsPerReceipt: 6,
            reviewControlPresses: 5,
            medianReviewControlPressesPerReceipt: 5,
            reviewTextEntryCharacters: 7,
            manualQueryCharacters: 8,
            completedReviews: 1,
            averageReviewDurationMs: 3000,
            averageIntakeToReviewReadyMs: 8000,
            averageIntakeToConfirmationMs: 11000,
          },
          repeat: {
            sessions: 3,
            eligibleStockLines: 3,
            repeatAliasEligible: 3,
            repeatAliasHits: 2,
            repeatAliasHitRate: 2 / 3,
            automaticPreselections: 2,
            wrongPreselections: 1,
            falsePreselectionRate: 0.5,
            corrections: 0,
            lineAmountEdits: 1,
            printedTotalEdits: 0,
            confirmationActions: 1,
            partialConfirmationActions: 0,
            finalConfirmationActions: 1,
            recoveryPhotos: 0,
            barcodeScans: 1,
            externalSearches: 1,
            trackedInterventions: 9,
            medianTrackedInterventionsPerReceipt: 3,
            reviewControlPresses: 9,
            medianReviewControlPressesPerReceipt: 3,
            reviewTextEntryCharacters: 12,
            manualQueryCharacters: 4,
            completedReviews: 1,
            averageReviewDurationMs: 2000,
            averageIntakeToReviewReadyMs: 5000,
            averageIntakeToConfirmationMs: 7000,
          },
        },
      }}
      purchases={[{
        id: "purchase-rendered",
        receiptDraftId: "draft-rendered-history",
        storeName: "History Market",
        purchasedAt: "2026-11-23T12:00:00.000Z",
        printedTotalMinor: 1299,
        lineCount: 3,
      }]}
      prices={[{
        id: "price-rendered",
        purchaseLineId: "line-rendered-history",
        productId: "product-rendered-history",
        displayName: "History pasta",
        rawText: "PASTA 500G",
        storeName: "History Market",
        observedAt: "2026-11-23T12:00:00.000Z",
        paidMinor: 249,
        currency: "EUR",
        basis: { kind: "line", paid: eur(249) },
      }]}
      movements={[{
        id: "movement-rendered",
        kind: "consume",
        operationId: "operation-rendered-history",
        lotId: "lot-rendered-history",
        productId: "product-rendered-history",
        displayName: "History pasta",
        quantity: 2,
        unit: "piece",
        occurredAt: "2026-11-23T13:00:00.000Z",
      }]}
        onBack={() => undefined}
      />
    </View>,
  );

  expect(screen.getByText("Matching quality")).toBeTruthy();
  expect(screen.getByText("First visit per retailer · match corrections/session")).toBeTruthy();
  expect(screen.getByText("1.0 (1/1)")).toBeTruthy();
  expect(screen.getByText("Repeat retailer visits · match corrections/session")).toBeTruthy();
  expect(screen.getByText("0.0 (0/3)")).toBeTruthy();
  expect(screen.getByText("Amount edits · printed-total edits")).toBeTruthy();
  expect(screen.getByText("Confirmation actions · recovery photos")).toBeTruthy();
  expect(screen.getByText("Partial confirmations · final confirmations")).toBeTruthy();
  expect(screen.getByText("Tracked receipt interventions · median per receipt")).toBeTruthy();
  expect(screen.getByText("17 · 4.5")).toBeTruthy();
  expect(screen.getByText("Tracked actionable review-control presses · median per receipt")).toBeTruthy();
  expect(screen.getByText("14 · 3.5")).toBeTruthy();
  expect(screen.getByText("Committed receipt-review text characters")).toBeTruthy();
  expect(screen.getByText("19")).toBeTruthy();
  expect(screen.getAllByText("2 · 1")).toHaveLength(2);
  expect(screen.getByText("First visit per retailer · tracked receipt edits/session")).toBeTruthy();
  expect(screen.getByText("3.0 (3/1)")).toBeTruthy();
  expect(screen.getByText("Repeat retailer visits · tracked receipt edits/session")).toBeTruthy();
  expect(screen.getByText("0.3 (1/3)")).toBeTruthy();
  expect(screen.getByText("Manual product-search characters")).toBeTruthy();
  expect(screen.getByText("12")).toBeTruthy();
  expect(screen.getByText("Average intake-to-review-ready wait")).toBeTruthy();
  expect(screen.getByText("Average intake-to-confirmation time")).toBeTruthy();
  expect(screen.getByText("9 s")).toBeTruthy();
  expect(screen.getByText("First visit per retailer · product-search characters/session")).toBeTruthy();
  expect(screen.getByText("8.0 (8/1)")).toBeTruthy();
  expect(screen.getByText("Repeat retailer visits · product-search characters/session")).toBeTruthy();
  expect(screen.getByText("1.3 (4/3)")).toBeTruthy();
  expect(screen.getByText("First visit per retailer · committed review text characters/session")).toHaveStyle({ flex: 1, minWidth: 0 });
  expect(screen.getByText("7.0 (7/1)")).toHaveStyle({ width: "45%", minWidth: 0, flexShrink: 1, textAlign: "right" });
  expect(screen.getByText("Repeat retailer visits · committed review text characters/session")).toBeTruthy();
  expect(screen.getByText("4.0 (12/3)")).toBeTruthy();
  expect(screen.getByText("First visit per retailer · median tracked interventions/receipt")).toBeTruthy();
  expect(screen.getByText("Repeat retailer visits · median tracked interventions/receipt")).toBeTruthy();
  expect(screen.getByText("First visit per retailer · median actionable review-control presses/receipt")).toBeTruthy();
  expect(screen.getByText("Repeat retailer visits · median actionable review-control presses/receipt")).toBeTruthy();
  expect(screen.getByText("First visit per retailer · average review duration")).toBeTruthy();
  expect(screen.getByText("3 s")).toBeTruthy();
  expect(screen.getByText("Repeat retailer visits · average review duration")).toBeTruthy();
  expect(screen.getByText("2 s")).toBeTruthy();
  expect(screen.getByText("First visit per retailer · average intake-to-review-ready wait")).toBeTruthy();
  expect(screen.getByText("8 s")).toBeTruthy();
  expect(screen.getByText("Repeat retailer visits · average intake-to-review-ready wait")).toBeTruthy();
  expect(screen.getByText("5 s")).toBeTruthy();
  expect(screen.getByText("First visit per retailer · average intake-to-confirmation time")).toBeTruthy();
  expect(screen.getByText("11 s")).toBeTruthy();
  expect(screen.getByText("Repeat retailer visits · average intake-to-confirmation time")).toBeTruthy();
  expect(screen.getAllByText("7 s")).toHaveLength(2);
  expect(screen.getByText(/Tracked receipt edits add durable amount and printed-total edits/)).toBeTruthy();
  expect(screen.getByText(/Tracked interventions count durable semantic actions/)).toBeTruthy();
  expect(screen.getByText(/Literal tap count remains open/)).toBeTruthy();
  expect(screen.getByText(/Product-search typing counts only recorded manual matching query characters/)).toBeTruthy();
  expect(screen.getByText(/Committed review text characters count changed amount and printed-total text/)).toBeTruthy();
  expect(screen.getByText(/Intake-to-review-ready wait starts when durable receipt intake is accepted/)).toBeTruthy();
  expect(screen.getByText(/Intake-to-confirmation time spans durable receipt intake acceptance/)).toBeTruthy();
  expect(screen.getByText("Recorded statistics")).toBeTruthy();
  expect(screen.getByText("42,00 €")).toBeTruthy();
  expect(screen.getByText("39,00 €")).toBeTruthy();
  expect(screen.getByText("3,00 €")).toBeTruthy();
  expect(screen.getByText("350 g + 1× · 3 movements")).toBeTruthy();
  expect(screen.getByText("125 ml · 1 movement")).toBeTruthy();
  expect(screen.getByText("Available pantry nutrition")).toBeTruthy();
  expect(screen.getByText("Energy 500 kcal known · Protein 20 g · Fat 12 g est. · Carbs unavailable · 2/3 lots complete · 1 estimated · incomplete")).toBeTruthy();
  expect(screen.getByText("1.5× · 2 meals")).toBeTruthy();
  expect(screen.getByText("1× · 1 meal")).toBeTruthy();
  expect(screen.getByText("3,25 € known · 1/2 meals complete · incomplete")).toBeTruthy();
  expect(screen.getByText("1,75 € · 1/1 meals complete")).toBeTruthy();
  expect(screen.getByText("Energy 420 kcal known · Protein unavailable · Fat 14 g est. · 1/2 meals complete · 1 estimated · incomplete")).toBeTruthy();
  expect(screen.getByText("Energy 210 kcal · Protein 8 g · 1/1 meals complete")).toBeTruthy();
  expect(screen.getByText(/current positive pantry remainder/)).toBeTruthy();
  expect(screen.getByText(/Preparation use does not count as eating/)).toBeTruthy();
  expect(screen.getByText("67% (2/3)")).toBeTruthy();
  expect(screen.getByText("History Market")).toBeTruthy();
  expect(screen.getByText("12,99 € · 3 lines")).toBeTruthy();
  expect(screen.getByText("History pasta")).toBeTruthy();
  expect(screen.getByText("History Market · PASTA 500G")).toBeTruthy();
  expect(screen.getByText("consume · History pasta")).toBeTruthy();
  expect(screen.getByText("2×")).toBeTruthy();
});

test("history virtualizes a large purchase history while retaining all list data", () => {
  const purchases = Array.from({ length: 5000 }, (_, index) => ({
    id: `purchase-large-${index + 1}`,
    receiptDraftId: `draft-large-${index + 1}`,
    storeName: `History store ${index + 1}`,
    purchasedAt: new Date(2020, 0, 1 + index).toISOString(),
    printedTotalMinor: 2400 + index,
    lineCount: 8,
  }));
  const view = render(
    <HistoryScreen
      matchingMetrics={null}
      purchases={purchases}
      prices={[]}
      movements={[]}
      onBack={() => undefined}
    />,
  );

  expect(screen.getByText("History store 1")).toBeTruthy();
  expect(screen.queryByText("History store 5000")).toBeNull();
  const list = view.UNSAFE_getByType(SectionList);
  expect(list.props.sections[0].data).toHaveLength(5000);
  expect(list.props.sections[0].data[4999]).toEqual(purchases[4999]);
});

test("history retains a renderable final record and exposes its back footer", () => {
  const onBack = jest.fn();
  const purchases = Array.from({ length: 40 }, (_, index) => ({
    id: `purchase-scroll-${index + 1}`,
    receiptDraftId: `draft-scroll-${index + 1}`,
    storeName: `History scroll store ${index + 1}`,
    purchasedAt: new Date(2026, 0, 1 + index).toISOString(),
    printedTotalMinor: 2400 + index,
    lineCount: 8,
  }));
  const view = render(
    <HistoryScreen
      matchingMetrics={null}
      purchases={purchases}
      prices={[]}
      movements={[]}
      onBack={onBack}
    />,
  );

  const list = view.UNSAFE_getByType(SectionList);
  fireEvent.press(view.getByRole("button", { name: "Back to Kitchen" }));
  expect(onBack).toHaveBeenCalledTimes(1);
  const finalPurchase = list.props.sections[0].data[purchases.length - 1];
  const finalRow = render(list.props.renderItem({ item: finalPurchase }));
  expect(finalRow.getByText("History scroll store 40")).toBeTruthy();
});

test("product detail keeps barcode-dependent refresh disabled and exposes error and back states", () => {
  const onRefreshPrices = jest.fn();
  const onRefreshWebFacts = jest.fn();
  const onBack = jest.fn();
  const commonProps = {
    busy: false,
    usdaQuery: "",
    usdaCandidates: [],
    message: null,
    onRefreshPrices,
    onRefreshWebFacts,
    onSaveManualField: jest.fn(),
    onUsdaQueryChange: jest.fn(),
    onSearchGenericFood: jest.fn(),
    onSelectGenericFood: jest.fn(),
    onBack,
  };
  const view = render(
    <ProductDetailScreen
      {...commonProps}
      detail={packagedProductDetail()}
      error={null}
    />,
  );

  expect(screen.getByRole("button", { name: "Refresh public prices" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Refresh web product facts" })).toBeDisabled();
  expect(screen.getByText("Package quantity · Unknown")).toBeTruthy();
  expect(screen.getByText("Pack count · Unknown")).toBeTruthy();
  expect(screen.getByText("Ingredients · Unknown")).toBeTruthy();
  expect(screen.getByText("Allergens · Unknown")).toBeTruthy();
  expect(screen.getByText("Nutrition coverage · Unknown")).toBeTruthy();
  expect(screen.getByText("No saved product facts yet.")).toBeTruthy();
  expect(screen.getByText("No public price observations saved.")).toBeTruthy();
  expect(screen.getByText("No external product fields have been saved yet.")).toBeTruthy();

  view.rerender(
    <ProductDetailScreen
      {...commonProps}
      detail={{
        ...packagedProductDetail("4006381333931"),
        fields: [{
          fieldName: "brand",
          value: "Package Dairy",
          provider: "stocktake_label",
          providerRecordId: "stocktake-1:label-1:proposal-1",
          fetchedAt: "2026-11-27T12:00:00.000Z",
          confidence: 0.93,
          userOverride: false,
        }],
      }}
      error="Price provider unavailable"
    />,
  );
  expect(screen.getByRole("alert")).toHaveTextContent("Price provider unavailable");
  expect(screen.getByText("Saved product facts")).toBeTruthy();
  expect(screen.getByText("Brand")).toBeTruthy();
  expect(screen.getAllByText("Package Dairy").length).toBeGreaterThan(0);
  expect(screen.getAllByText(/stocktake_label .* confidence 93%/).length).toBeGreaterThan(0);
  fireEvent.press(screen.getByRole("button", { name: "Refresh public prices" }));
  fireEvent.press(screen.getByRole("button", { name: "Refresh web product facts" }));
  fireEvent.press(screen.getByRole("button", { name: "Back" }));
  expect(onRefreshPrices).toHaveBeenCalledTimes(1);
  expect(onRefreshWebFacts).toHaveBeenCalledTimes(1);
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("product detail separates net content, drained weight and servings from the number of packs", () => {
  const props = {
    busy: false, usdaQuery: "", usdaCandidates: [], message: null, error: null,
    onRefreshPrices: jest.fn(), onRefreshWebFacts: jest.fn(), onSaveManualField: jest.fn(),
    onUsdaQueryChange: jest.fn(), onSearchGenericFood: jest.fn(), onSelectGenericFood: jest.fn(), onBack: jest.fn(),
  };
  const detail = (value: string): ProductDetail => ({
    ...packagedProductDetail(),
    fields: [{ fieldName: "quantity_text", value, provider: "openfoodfacts", providerRecordId: "4006381333931",
      fetchedAt: "2026-11-30T12:00:00.000Z", userOverride: false }],
  });
  const view = render(<ProductDetailScreen {...props} detail={detail("400 g; Abtropfgewicht 240 g; 3 Portionen")} />);
  expect(screen.getByText("Net content · 400 g")).toBeTruthy();
  expect(screen.getByText("Drained weight · 240 g")).toBeTruthy();
  expect(screen.getByText("Declared servings · 3")).toBeTruthy();
  expect(screen.getByText("Pack count · Unknown")).toBeTruthy();
  view.rerender(<ProductDetailScreen {...props} detail={detail("4 servings")} />);
  expect(screen.getByText("Package quantity · Unknown")).toBeTruthy();
  expect(screen.getByText("Declared servings · 4")).toBeTruthy();
  view.rerender(<ProductDetailScreen {...props} detail={detail("6 × 90 g")} />);
  expect(screen.getByText("Pack count · Known")).toBeTruthy();
  expect(screen.getByText("Net content · 540 g")).toBeTruthy();
  const changed = detail("6 × 90 g");
  changed.fields.push(
    { ...changed.fields[0]!, fieldName: "package_quantity", value: { value: 90, unit: "g" } },
    { ...changed.fields[0]!, fieldName: "pack_count", value: 3 },
  );
  view.rerender(<ProductDetailScreen {...props} detail={changed} />);
  expect(screen.getByText("Package quantity · Check label")).toBeTruthy();
  expect(screen.getByText("Pack count · Check label")).toBeTruthy();

  const label = detail("400 g");
  const base = label.fields[0]!;
  label.fields.push(
    { ...base, fieldName: "ingredients", value: "Hafer", language: "de", sourceDate: "2026-11-29T12:00:00Z", decision: "accepted" },
    { ...base, fieldName: "allergens", value: "en:unknown", decision: "unknown" },
    { ...base, fieldName: "traces", value: "May contain nuts", decision: "accepted" },
    { ...base, fieldName: "label_claims", value: "Gluten-free, Organic", decision: "accepted" },
    { ...base, fieldName: "last_catalog_change", value: ["package", "ingredients"] },
  );
  view.rerender(<ProductDetailScreen {...props} detail={label} />);
  expect(screen.getByText("Check your package")).toBeTruthy();
  expect(screen.getByText(/catalog changed for package size or count, ingredients/)).toBeTruthy();
  expect(screen.getByText(/Language de · Source updated/)).toBeTruthy();
  expect(screen.getByText("Allergens · Unknown")).toBeTruthy();
  expect(screen.getByText("Precautionary traces · Known")).toBeTruthy();
  expect(screen.getByText("Label claims")).toBeTruthy();
  expect(screen.getByText(/does not establish that a product is allergen-free/)).toBeTruthy();
});

test("product detail surfaces saved package and nutrition facts with their source", () => {
  render(
    <ProductDetailScreen
      detail={{
        ...packagedProductDetail("4006381333931"),
        nutrition: {
          basisUnit: "g",
          components: [
            { key: "energyKcal", unit: "kcal", per100: 64, decision: "accepted", sourceIds: ["label"] },
            { key: "proteinG", unit: "g", per100: 3.4, decision: "accepted", sourceIds: ["label"] },
            { key: "fatG", unit: "g", per100: null, decision: "missing", sourceIds: [] },
            { key: "carbohydrateG", unit: "g", per100: null, decision: "missing", sourceIds: [] },
          ],
          sources: [{ enrichmentFieldId: "label", provider: "stocktake_label", providerRecordId: "stocktake-1:label-1:proposal-1",
            fetchedAt: "2026-11-30T13:00:00.000Z", confidence: 0.9, userOverride: false, basis: { quantity: 100, unit: "g" } }],
        },
        fields: [
          {
            fieldName: "quantity_text",
            value: "500 ml",
            provider: "keenable",
            providerRecordId: "https://example.test/product",
            fetchedAt: "2026-11-30T12:00:00.000Z",
            userOverride: false,
          },
          {
            fieldName: "pack_count",
            value: 2,
            provider: "stocktake_label",
            providerRecordId: "stocktake-1:label-1:proposal-1",
            fetchedAt: "2026-11-30T13:00:00.000Z",
            confidence: 0.88,
            userOverride: false,
          },
          {
            fieldName: "nutriments",
            value: { "energy-kcal_100g": 64, proteins_100g: 3.4 },
            provider: "stocktake_label",
            providerRecordId: "stocktake-1:label-1:proposal-1",
            fetchedAt: "2026-11-30T13:00:00.000Z",
            confidence: 0.9,
            userOverride: false,
          },
        ],
      }}
      busy={false}
      usdaQuery=""
      usdaCandidates={[]}
      message={null}
      error={null}
      onRefreshPrices={jest.fn()}
      onRefreshWebFacts={jest.fn()}
      onSaveManualField={jest.fn()}
      onUsdaQueryChange={jest.fn()}
      onSearchGenericFood={jest.fn()}
      onSelectGenericFood={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.queryByText("500 ml")).toBeNull();
  expect(screen.getByText("Pack count")).toBeTruthy();
  expect(screen.getAllByText("2").length).toBeGreaterThan(0);
  expect(screen.getByText("Nutrition")).toBeTruthy();
  expect(screen.getByText("Package quantity · Unknown")).toBeTruthy();
  expect(screen.getByText("Pack count · Known")).toBeTruthy();
  expect(screen.getByText("Ingredients · Unknown")).toBeTruthy();
  expect(screen.getByText("Allergens · Unknown")).toBeTruthy();
  expect(screen.getByText("Nutrition per 100 g · Partial · 2/4 core fields")).toBeTruthy();
  expect(screen.getByText("Protein · 3.4 g · stocktake_label")).toBeTruthy();
  expect(screen.getAllByText(/energy-kcal_100g/).length).toBeGreaterThan(0);
  expect(screen.queryByText(/keenable/)).toBeNull();
  expect(screen.getAllByText(/stocktake_label .* confidence 88%/).length).toBeGreaterThan(0);
});

test("generic USDA references remain separate from food facts and cached web suggestions cannot prefill corrections", () => {
  const field = { provider: "usda_fooddata_central", fetchedAt: "2026-11-30T12:00:00.000Z", userOverride: false };
  render(<ProductDetailScreen
    detail={{ product: { id: "oats", kind: "generic", displayName: "Oats" }, publicPrices: [], fields: [
      { ...field, fieldName: "usda_description", value: "Rolled oats" },
      { ...field, fieldName: "usda_nutrients", value: [{ name: "Protein", value: 4 }] },
      { ...field, fieldName: "ingredients", value: "Unreviewed text", provider: "keenable", userOverride: true },
    ] }}
    busy={false} usdaQuery="" usdaCandidates={[]} message={null} error={null}
    onRefreshPrices={jest.fn()} onRefreshWebFacts={jest.fn()} onSaveManualField={jest.fn()}
    onUsdaQueryChange={jest.fn()} onSearchGenericFood={jest.fn()} onSelectGenericFood={jest.fn()} onBack={jest.fn()}
  />);
  expect(screen.getByText("Saved reference · Rolled oats")).toBeTruthy();
  expect(screen.getByText(/does not change pantry or recipe nutrition/)).toBeTruthy();
  expect(screen.getByText("Nutrition coverage · Unknown")).toBeTruthy();
  expect(screen.getByLabelText("Ingredients")).toHaveProp("value", "");
  expect(screen.queryByText("Unreviewed text")).toBeNull();
});

test("product fact coverage suppresses conflicting provider values and honors manual overrides", () => {
  const detail = packagedProductDetail("4006381333931");
  render(
    <ProductDetailScreen
      detail={{
        ...detail,
        nutrition: {
          basisUnit: "g",
          components: [
            { key: "energyKcal", unit: "kcal", per100: null, decision: "conflict", sourceIds: ["off", "label"] },
            { key: "proteinG", unit: "g", per100: 3.4, decision: "accepted", sourceIds: ["off", "label"] },
            { key: "fatG", unit: "g", per100: 1.5, decision: "accepted", sourceIds: ["off", "label"] },
            { key: "carbohydrateG", unit: "g", per100: 8.2, decision: "accepted", sourceIds: ["off", "label"] },
          ],
          sources: ["openfoodfacts", "stocktake_label"].map((provider, i) => ({
            enrichmentFieldId: i ? "label" : "off", provider, providerRecordId: null,
            fetchedAt: "2026-11-30T12:00:00.000Z", confidence: null, userOverride: false, basis: { quantity: 100, unit: "g" },
          })),
        },
        fields: [
          {
            fieldName: "quantity_text",
            value: "500 ml",
            provider: "openfoodfacts",
            providerRecordId: "4006381333931",
            fetchedAt: "2026-11-30T12:00:00.000Z",
            userOverride: false,
          },
          {
            fieldName: "quantity_text",
            value: "1 l",
            provider: "keenable",
            providerRecordId: "https://example.test/product",
            fetchedAt: "2026-11-30T13:00:00.000Z",
            userOverride: false,
          },
          {
            fieldName: "pack_count",
            value: 2,
            provider: "openfoodfacts",
            providerRecordId: "4006381333931",
            fetchedAt: "2026-11-30T12:00:00.000Z",
            userOverride: false,
          },
          {
            fieldName: "pack_count",
            value: 2,
            provider: "stocktake_label",
            providerRecordId: "stocktake-1:label-1:proposal-1",
            fetchedAt: "2026-11-30T13:00:00.000Z",
            userOverride: false,
          },
          {
            fieldName: "ingredients", decision: "superseded",
            value: "Milk",
            provider: "openfoodfacts",
            providerRecordId: "4006381333931",
            fetchedAt: "2026-11-30T12:00:00.000Z",
            userOverride: false,
          },
          {
            fieldName: "ingredients", decision: "override",
            value: "Oats",
            provider: "manual",
            providerRecordId: "household:legacy",
            fetchedAt: "2026-11-30T14:00:00.000Z",
            userOverride: true,
          },
          {
            fieldName: "allergens", decision: "accepted",
            value: "Milk",
            provider: "openfoodfacts",
            providerRecordId: "4006381333931",
            fetchedAt: "2026-11-30T12:00:00.000Z",
            userOverride: false,
          },
          {
            fieldName: "allergens",
            value: "Soy",
            provider: "keenable",
            providerRecordId: "https://example.test/product",
            fetchedAt: "2026-11-30T13:00:00.000Z",
            userOverride: false,
          },
          {
            fieldName: "nutriments",
            value: { "energy-kcal_100g": 64, proteins_100g: 3.4, fat_100g: 1.5, carbohydrates_100g: 8.2 },
            provider: "openfoodfacts",
            providerRecordId: "4006381333931",
            fetchedAt: "2026-11-30T12:00:00.000Z",
            userOverride: false,
          },
          {
            fieldName: "nutriments",
            value: { "energy-kcal_100g": 70, proteins_100g: 3.4, fat_100g: 1.5, carbohydrates_100g: 8.2 },
            provider: "stocktake_label",
            providerRecordId: "stocktake-1:label-1:proposal-1",
            fetchedAt: "2026-11-30T13:00:00.000Z",
            userOverride: false,
          },
        ],
      }}
      busy={false}
      usdaQuery=""
      usdaCandidates={[]}
      message={null}
      error={null}
      onRefreshPrices={jest.fn()}
      onRefreshWebFacts={jest.fn()}
      onSaveManualField={jest.fn()}
      onUsdaQueryChange={jest.fn()}
      onSearchGenericFood={jest.fn()}
      onSelectGenericFood={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText("Package quantity · Known")).toBeTruthy();
  expect(screen.getByText("Pack count · Known")).toBeTruthy();
  expect(screen.getByText("Ingredients · Known")).toBeTruthy();
  expect(screen.getByText("Allergens · Known")).toBeTruthy();
  expect(screen.getByText("Nutrition per 100 g · Partial · 3/4 core fields")).toBeTruthy();
  expect(screen.getByText(/Energy · Sources disagree/)).toBeTruthy();
  expect(screen.getByText(/Protein · 3.4 g · openfoodfacts, stocktake_label/)).toBeTruthy();
  expect(screen.getByText("Unknown means no usable saved evidence is available for that fact.")).toBeTruthy();
});

test("product detail saves manual ingredients, allergens, and partial per-100g nutrition", async () => {
  const onSaveManualField = jest.fn(async () => false);
  render(
    <ProductDetailScreen
      detail={{
        ...packagedProductDetail("4006381333931"),
        manualRevisions: { ingredients: "a".repeat(64), allergens: "b".repeat(64), nutriments: "c".repeat(64) },
        fields: [{
          fieldName: "ingredients",
          value: "Oats",
          provider: "manual",
          providerRecordId: "household:legacy",
          fetchedAt: "2026-11-29T04:00:00.000Z",
          userOverride: true,
        }],
      }}
      busy={false}
      usdaQuery=""
      usdaCandidates={[]}
      message={null}
      error={null}
      onRefreshPrices={jest.fn()}
      onRefreshWebFacts={jest.fn()}
      onSaveManualField={onSaveManualField}
      onUsdaQueryChange={jest.fn()}
      onSearchGenericFood={jest.fn()}
      onSelectGenericFood={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  const ingredientsInput = screen.getByLabelText("Ingredients");
  expect(ingredientsInput.props.value).toBe("Oats");
  fireEvent.changeText(ingredientsInput, "Oats, water");
  fireEvent.press(screen.getByRole("button", { name: "Save ingredients" }));
  expect(onSaveManualField).toHaveBeenNthCalledWith(1, { fieldName: "ingredients", value: "Oats, water", expectedRevision: "a".repeat(64) });

  expect(screen.getByRole("button", { name: "Save allergens" })).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("Allergens"), "Milk");
  fireEvent.press(screen.getByRole("button", { name: "Save allergens" }));
  expect(onSaveManualField).toHaveBeenNthCalledWith(2, { fieldName: "allergens", value: "Milk", expectedRevision: "b".repeat(64) });

  expect(screen.getByRole("button", { name: "Save nutrition" })).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("Energy kcal per 100 g"), "42,5");
  fireEvent.changeText(screen.getByLabelText("Protein per 100 g"), "3.2");
  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Save nutrition" })));
  expect(onSaveManualField).toHaveBeenNthCalledWith(3, {
    fieldName: "nutriments", expectedRevision: "c".repeat(64),
    value: {
      "energy-kcal_100g": 42.5,
      proteins_100g: 3.2,
    },
  });
  expect(screen.getByLabelText("Protein per 100 g")).toHaveProp("value", "3.2");
  fireEvent.press(screen.getByLabelText("Discard nutrition changes"));
  fireEvent.press(screen.getByLabelText("Mark Fat unknown"));
  await act(async () => fireEvent.press(screen.getByLabelText("Save nutrition")));
  expect(onSaveManualField).toHaveBeenLastCalledWith({
    fieldName: "nutriments", expectedRevision: "c".repeat(64), value: { fat_100g: "unknown" },
  });
  fireEvent.press(screen.getByLabelText("Use sources for Fat"));
  await act(async () => fireEvent.press(screen.getByLabelText("Save nutrition")));
  expect(onSaveManualField).toHaveBeenLastCalledWith({
    fieldName: "nutriments", expectedRevision: "c".repeat(64), value: { fat_100g: "clear" },
  });
});

test("receipt intake exposes the real image actions and disables them until the database is ready", () => {
  const onTakePhoto = jest.fn();
  const onChooseImage = jest.fn();

  const view = render(
    <ReceiptIntakeScreen
      onSubmitManual={jest.fn()}
      onRetryManual={jest.fn()}
      session={null}
      sourceAvailable
      busy={false}
      databaseReady={false}
      message={null}
      error={null}
      onAnalyze={jest.fn()}
      onTakePhoto={onTakePhoto}
      onChooseImage={onChooseImage}
      onRestoreSource={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByRole("button", { name: "Take receipt photo" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Choose receipt image" })).toBeDisabled();

  view.rerender(
    <ReceiptIntakeScreen
      onSubmitManual={jest.fn()}
      onRetryManual={jest.fn()}
      session={null}
      sourceAvailable
      busy={false}
      databaseReady
      message={null}
      error={null}
      onAnalyze={jest.fn()}
      onTakePhoto={onTakePhoto}
      onChooseImage={onChooseImage}
      onRestoreSource={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  fireEvent.press(screen.getByRole("button", { name: "Take receipt photo" }));
  fireEvent.press(screen.getByRole("button", { name: "Choose receipt image" }));
  expect(onTakePhoto).toHaveBeenCalledTimes(1);
  expect(onChooseImage).toHaveBeenCalledTimes(1);
});

test("a fresh replacement session offers restoration without looking up an unsent receipt", () => {
  const session = { ...receiptSessionForRender(), source_uri: MISSING_RECEIPT_SOURCE_URI };
  const onResumeReview = jest.fn();
  const view = render(<KitchenScreen {...kitchenProps({ session, onResumeReview })} />);
  expect(screen.getByText("Receipt image needed")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Continue receipt" }));
  expect(onResumeReview).toHaveBeenCalledTimes(1);

  view.unmount();
  const restore = jest.fn();
  render(<ReceiptIntakeScreen session={session} sourceAvailable={false}
    busy={false} databaseReady message={null} error={null}
    onCheckManualRecovery={jest.fn()} onAnalyze={jest.fn()} onSubmitManual={jest.fn()}
    onRetryManual={jest.fn()} onTakePhoto={jest.fn()} onChooseImage={jest.fn()}
    onRestoreSource={restore} onBack={jest.fn()} />);
  expect(screen.queryByText("Check receipt on server")).toBeNull();
  expect(screen.getByRole("button", { name: "Analyze receipt" })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Restore receipt image" }));
  expect(restore).toHaveBeenCalledTimes(1);
});

test.each([false, true])("receipt intake offers restoration for missing media (JPEG still present: %s)", async jpegPresent => {
  const check = jest.fn(async () => null);
  const onAnalyze = jest.fn();
  const onRestoreSource = jest.fn();
  render(
    <ReceiptIntakeScreen
      onSubmitManual={jest.fn()}
      onRetryManual={jest.fn()}
      session={receiptSessionForRender()}
      sourceAvailable={jpegPresent}
      originalMissing={jpegPresent}
      onCheckManualRecovery={check}
      busy={false}
      databaseReady
      message={null}
      error={null}
      onAnalyze={onAnalyze}
      onTakePhoto={jest.fn()}
      onChooseImage={jest.fn()}
      onRestoreSource={onRestoreSource}
      onBack={jest.fn()}
    />,
  );

  if (jpegPresent) {
    expect(screen.getByText(/HEIC original is missing/)).toBeTruthy();
    // An existing attempt can still retrieve a draft accepted by the server.
    expect(screen.getByRole("button", { name: "Analyze receipt" })).toBeEnabled();
  } else {
    expect(screen.getByText("Receipt image is no longer available on this device.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Analyze receipt" })).toBeDisabled();
  }
  await act(async () => {
    fireEvent.press(screen.getByRole("button", { name: "Check receipt on server" }));
  });
  expect(check).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText("Store name")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Restore receipt image" }));
  expect(onRestoreSource).toHaveBeenCalledTimes(1);
  expect(onAnalyze).not.toHaveBeenCalled();
});

test("receipt intake submits the explicitly edited Android purchase date", () => {
  const onAnalyze = jest.fn();
  render(
    <ReceiptIntakeScreen
      onSubmitManual={jest.fn()}
      onRetryManual={jest.fn()}
      session={receiptSessionForRender()}
      sourceAvailable
      nativeReceiptSubmissionEnabled
      busy={false}
      databaseReady
      message={null}
      error={null}
      onAnalyze={onAnalyze}
      onTakePhoto={jest.fn()}
      onChooseImage={jest.fn()}
      onRestoreSource={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText(/this phone reads the text and sends it with the image to your household server/i)).toBeTruthy();
  expect(screen.getByText(/Check the printed receipt date/)).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Purchase date"), "2026-11-12");
  fireEvent.press(screen.getByRole("button", { name: "Analyze receipt" }));
  expect(onAnalyze).toHaveBeenCalledWith("2026-11-12");
});

test("receipt intake keeps the local OCR preview hidden by default", () => {
  render(
    <ReceiptIntakeScreen
      onSubmitManual={jest.fn()}
      onRetryManual={jest.fn()}
      session={receiptSessionForRender()}
      sourceAvailable
      busy={false}
      databaseReady
      message={null}
      error={null}
      onAnalyze={jest.fn()}
      onTakePhoto={jest.fn()}
      onChooseImage={jest.fn()}
      onRestoreSource={jest.fn()}
      onBack={jest.fn()}
      onPreviewLocalOcr={jest.fn()}
    />,
  );

  expect(screen.getByText(/sends the image to your household server for analysis/i)).toBeTruthy();
  expect(screen.queryByText(/Local receipt OCR/i)).toBeNull();
  expect(screen.queryByRole("button", { name: "Preview local OCR (QA)" })).toBeNull();
});

test("receipt intake QA preview shows native text and geometry without submitting a purchase", async () => {
  const session = receiptSessionForRender();
  const onAnalyze = jest.fn();
  const onPreviewLocalOcr = jest.fn(async () => ({
    engine: "mlkit-latin-bundled" as const,
    imageWidth: 1200,
    imageHeight: 1800,
    rotationDegrees: 0,
    coordinateSystem: "mlkit-image-pixels" as const,
    lines: [{
      id: "line-1",
      text: "Bio Äpfel",
      bounds: { left: 100, top: 120, right: 310, bottom: 150 },
      corners: null,
      confidence: 0.91,
      elements: [{
        id: "line-1-element-1",
        text: "Bio",
        bounds: { left: 100, top: 120, right: 160, bottom: 150 },
        corners: null,
        confidence: 0.94,
      }],
    }],
  }));

  render(
    <ReceiptIntakeScreen
      onSubmitManual={jest.fn()}
      onRetryManual={jest.fn()}
      session={session}
      sourceAvailable
      busy={false}
      databaseReady
      message={null}
      error={null}
      onAnalyze={onAnalyze}
      onTakePhoto={jest.fn()}
      onChooseImage={jest.fn()}
      onRestoreSource={jest.fn()}
      onBack={jest.fn()}
      showLocalOcrQa
      onPreviewLocalOcr={onPreviewLocalOcr}
    />,
  );

  await act(async () => {
    fireEvent.press(screen.getByRole("button", { name: "Preview local OCR (QA)" }));
  });

  expect(onPreviewLocalOcr).toHaveBeenCalledWith(session.source_uri);
  expect(screen.getByText("Local OCR preview (QA only)")).toBeTruthy();
  expect(screen.getByText("This local preview is read-only. It does not create a receipt draft or change stock.")).toBeTruthy();
  expect(screen.getByText("Bio Äpfel")).toBeTruthy();
  expect(screen.getByText("Line box 100, 120, 310, 150 · confidence 0.91")).toBeTruthy();
  expect(screen.getByText(/1 positioned parser observations · 0 unresolved geometry\/amount issues · parser cannot reconcile receipt/)).toBeTruthy();
  expect(screen.getByText("↳ Bio · box 100, 120, 160, 150 · confidence 0.94")).toBeTruthy();
  expect(onAnalyze).not.toHaveBeenCalled();
});

test("receipt intake keeps parser status with a full native OCR result", async () => {
  const nativeLines = Array.from({ length: 130 }, (_, index) => ({
    id: `native-${index}`,
    text: `Unmatched receipt line ${index}`,
    bounds: { left: 20, top: index * 10, right: 700, bottom: index * 10 + 9 },
    corners: null,
    confidence: null,
    elements: [],
  }));
  const onPreviewLocalOcr = jest.fn(async () => ({
    engine: "mlkit-latin-bundled" as const,
    coordinateSystem: "mlkit-image-pixels" as const,
    imageWidth: 1200,
    imageHeight: 1800,
    rotationDegrees: 0,
    lines: nativeLines,
  }));
  render(<ReceiptIntakeScreen
    session={receiptSessionForRender()}
    sourceAvailable
    busy={false}
    databaseReady
    message={null}
    error={null}
    onAnalyze={jest.fn()}
    onSubmitManual={jest.fn()}
    onRetryManual={jest.fn()}
    onTakePhoto={jest.fn()}
    onChooseImage={jest.fn()}
    onRestoreSource={jest.fn()}
    onBack={jest.fn()}
    showLocalOcrQa
    onPreviewLocalOcr={onPreviewLocalOcr}
  />);

  await act(async () => fireEvent.press(screen.getByRole("button", { name: "Preview local OCR (QA)" })));
  expect(screen.getByText(/mlkit-latin-bundled · 1200 × 1800 px · rotation 0° · 130 lines/)).toBeTruthy();
  expect(screen.getByText(/130 positioned parser observations · 0 unresolved geometry\/amount issues/)).toBeTruthy();
  expect(screen.getByText("Unmatched receipt line 129")).toBeTruthy();
});

test("receipt intake ignores a local OCR result after its source changes", async () => {
  const session = receiptSessionForRender();
  const result = {
    engine: "mlkit-latin-bundled" as const,
    imageWidth: 1200,
    imageHeight: 1800,
    rotationDegrees: 0,
    coordinateSystem: "mlkit-image-pixels" as const,
    lines: [],
  };
  let resolvePreview: ((value: typeof result) => void) | undefined;
  const onPreviewLocalOcr = jest.fn(() => new Promise<typeof result>((resolve) => {
    resolvePreview = resolve;
  }));
  const props = {
    onSubmitManual: jest.fn(),
    onRetryManual: jest.fn(),
    sourceAvailable: true,
    busy: false,
    databaseReady: true,
    message: null,
    error: null,
    onAnalyze: jest.fn(),
    onTakePhoto: jest.fn(),
    onChooseImage: jest.fn(),
    onRestoreSource: jest.fn(),
    onBack: jest.fn(),
    showLocalOcrQa: true,
    onPreviewLocalOcr,
  };
  const view = render(<ReceiptIntakeScreen {...props} session={session} />);

  fireEvent.press(screen.getByRole("button", { name: "Preview local OCR (QA)" }));
  await waitFor(() => expect(onPreviewLocalOcr).toHaveBeenCalledWith(session.source_uri));

  const replacement = {
    ...session,
    source_uri: `${session.source_uri}.replacement`,
    source_name: "replacement-receipt.jpg",
  };
  view.rerender(<ReceiptIntakeScreen {...props} session={replacement} />);
  await act(async () => resolvePreview?.(result));

  expect(screen.queryByText("Local OCR preview (QA only)")).toBeNull();
  expect(screen.queryByText("Recognizing the retained image on this device…")).toBeNull();
});

test("failed receipt manual entry follows preflight and stays bound to its retained source", async () => {
  const session = receiptSessionForRender();
  const check = jest.fn(async (): Promise<{ rows: never[]; nonEuroMarker?: string } | null> => null);
  const props = {
    onSubmitManual: jest.fn(), onRetryManual: jest.fn(), session,
    sourceAvailable: true, busy: false, databaseReady: true, message: null, error: null,
    onAnalyze: jest.fn(), onTakePhoto: jest.fn(), onChooseImage: jest.fn(),
    onRestoreSource: jest.fn(), onBack: jest.fn(), onCheckManualRecovery: check,
  };
  const view = render(<ReceiptIntakeScreen {...props} />);
  await act(async () => {
    fireEvent.press(screen.getByRole("button", { name: "Enter failed receipt manually" }));
  });
  expect(check).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText("Store name")).toBeNull();
  check.mockResolvedValueOnce({ rows: [], nonEuroMarker: "SEK" });
  await act(async () => {
    fireEvent.press(screen.getByRole("button", { name: "Enter failed receipt manually" }));
  });
  expect(screen.getByLabelText("Store name")).toBeTruthy();
  expect(screen.getByText(/The receipt may show SEK.*does not convert amounts/)).toBeTruthy();
  expect(screen.getByText(/Only enter a verified euro amount/)).toBeTruthy();
  expect(screen.getByLabelText("Paid total")).toHaveProp("value", "");
  expect(screen.getByLabelText("Item 1 paid amount")).toHaveProp("value", "");
  expect(screen.getByLabelText("Selected receipt image").props.source).toEqual({ uri: session.source_uri });
  expect(screen.queryByRole("button", { name: "Choose another receipt image" })).toBeNull();

  view.rerender(<ReceiptIntakeScreen {...props} sourceAvailable={false} />);
  expect(screen.getByRole("button", { name: "Review manual purchase" })).toBeEnabled();
  expect(screen.getByLabelText("Store name")).toBeEnabled();
  expect(screen.getByText("The local image is unavailable. Manual recovery will use the retained server copy if it is still available.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Cancel manual entry" }));
  expect(screen.queryByLabelText("Store name")).toBeNull();
  expect(screen.getByRole("button", { name: "Restore receipt image" })).toBeEnabled();

  view.rerender(<ReceiptIntakeScreen {...props} />);
  check.mockResolvedValueOnce({ rows: [] });
  await act(async () => {
    fireEvent.press(screen.getByRole("button", { name: "Enter failed receipt manually" }));
  });
  expect(screen.getByLabelText("Store name")).toBeTruthy();
  expect(screen.queryByText(/The receipt may show/)).toBeNull();
  view.rerender(<ReceiptIntakeScreen {...props} session={{ ...session, source_uri: "file:///replacement.jpg", source_name: "replacement.jpg" }} />);
  expect(screen.queryByLabelText("Store name")).toBeNull();
  expect(screen.getByText("replacement.jpg")).toBeTruthy();
  expect(props.onSubmitManual).not.toHaveBeenCalled();
});

test("receipt review exposes confirmation, error feedback and navigation for a ready draft", () => {
  const onConfirmPurchase = jest.fn();
  const onSavePrintedTotal = jest.fn(async () => {});
  const onSavePurchaseDate = jest.fn(async () => {});
  const onBack = jest.fn();
  // The Mi A3 has a 720px-wide display at a 2x logical scale (360dp).
  render(
    <View style={{ width: 360 }}>
      <ReceiptReviewScreen
        draft={readyReceiptDraft()}
        sourceUri="file:///receipt.jpg"
        sourceAvailable
        busy={false}
        savedOffline={false}
        error="Recovery evidence is temporarily unavailable"
        productOptions={[]}
        showProductMatching={false}
        matchingLineId={null}
        productSearch=""
        productDetail={null}
        recoveryPhotos={[]}
        recoveryUpload={null}
        confirmationNeedsRecovery={false}
        onToggleProductMatching={jest.fn()}
        onProductSearchChange={jest.fn()}
        onToggleMatch={jest.fn()}
        onCreateProduct={jest.fn()}
        onCreateGenericProduct={jest.fn()}
        onMatchProduct={jest.fn()}
        onRejectProduct={jest.fn()}
        onBarcodeLookup={jest.fn(async () => {})}
        onSearchExternal={jest.fn(async () => [])}
        onChooseExternal={jest.fn()}
        onImportExternalForRecovery={jest.fn(async () => null)}
        onOpenProductDetail={jest.fn()}
        onChooseRecoveryPhoto={jest.fn()}
        onTakeRecoveryPhoto={jest.fn()}
        onRetryRecoveryUpload={jest.fn(async () => true)}
        onRefreshRecoveryEvidence={jest.fn(async () => true)}
        onPollRecoveryEvidence={jest.fn(async () => true)}
        onRetryRecoveryDetection={jest.fn(async () => true)}
        onAssignRecoveryEvidence={jest.fn(async () => true)}
        onRejectRecoveryEvidence={jest.fn(async () => true)}
        onSavePrintedTotal={onSavePrintedTotal}
        onSavePurchaseDate={onSavePurchaseDate}
        onSaveReviewedAmount={jest.fn(async () => {})}
        onSaveReviewedQuantity={jest.fn(async () => true)}
        onDecideDuplicate={jest.fn()}
        onRecoverConfirmation={jest.fn()}
        onConfirmPurchase={onConfirmPurchase}
        onRefreshReview={jest.fn()}
        onRestoreSource={jest.fn()}
        onBack={onBack}
      />
    </View>,
  );

  expect(screen.getByTestId("receipt-purchase-date-controls").props.style).toMatchObject({
    flexDirection: "column",
    alignItems: "stretch",
  });
  expect(screen.getByLabelText("Purchase date and time").props.style).toEqual(
    expect.arrayContaining([expect.objectContaining({ width: "100%" })]),
  );
  expect(screen.getByTestId("receipt-review-scroll").props.style).toMatchObject({ flex: 1 });
  expect(screen.getByTestId("receipt-review-scroll").props.contentContainerStyle).toMatchObject({ paddingBottom: 48 });
  expect(screen.getByRole("header", { name: "Review receipt" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Review product matches · 0 new" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Correct quantity for Whole milk" })).toBeTruthy();
  expect(screen.getByRole("alert")).toHaveTextContent("Recovery evidence is temporarily unavailable");
  fireEvent.press(screen.getByRole("button", { name: "Save printed total" }));
  expect(onSavePrintedTotal).toHaveBeenCalledWith(199, 0);
  fireEvent.press(screen.getByRole("button", { name: "Save purchase date" }));
  expect(onSavePurchaseDate).toHaveBeenCalledWith("2026-11-24T08:00:00.000Z");
  fireEvent.changeText(screen.getByLabelText("Purchase date and time"), "2026-07-14 14:30");
  fireEvent.press(screen.getByRole("button", { name: "Save purchase date" }));
  expect(onSavePurchaseDate).toHaveBeenLastCalledWith(new Date(2026, 6, 14, 14, 30).toISOString());
  fireEvent.press(screen.getByRole("button", { name: "Confirm 1 ready line" }));
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  expect(onConfirmPurchase).toHaveBeenCalledTimes(1);
  expect(onBack).toHaveBeenCalledTimes(1);
});

test("cached receipt review shows a stale warning and disables edits until refreshed", () => {
  const onRefreshReview = jest.fn();
  const onSavePrintedTotal = jest.fn(async () => {});
  const onConfirmPurchase = jest.fn();
  render(
    <ReceiptReviewScreen
      draft={readyReceiptDraft()}
      sourceUri="file:///missing-receipt.jpg"
      sourceAvailable={false}
      busy={false}
      savedOffline
      error={null}
      productOptions={[]}
      showProductMatching
      matchingLineId={null}
      productSearch=""
      productDetail={null}
      recoveryPhotos={[]}
      recoveryUpload={null}
      confirmationNeedsRecovery={false}
      onToggleProductMatching={jest.fn()}
      onProductSearchChange={jest.fn()}
      onToggleMatch={jest.fn()}
      onCreateProduct={jest.fn()}
      onCreateGenericProduct={jest.fn()}
      onMatchProduct={jest.fn()}
      onRejectProduct={jest.fn()}
      onBarcodeLookup={jest.fn(async () => {})}
      onSearchExternal={jest.fn(async () => [])}
      onChooseExternal={jest.fn()}
      onImportExternalForRecovery={jest.fn(async () => null)}
      onOpenProductDetail={jest.fn()}
      onChooseRecoveryPhoto={jest.fn()}
      onTakeRecoveryPhoto={jest.fn()}
      onRetryRecoveryUpload={jest.fn(async () => true)}
      onRefreshRecoveryEvidence={jest.fn(async () => true)}
      onPollRecoveryEvidence={jest.fn(async () => true)}
      onRetryRecoveryDetection={jest.fn(async () => true)}
      onAssignRecoveryEvidence={jest.fn(async () => true)}
      onRejectRecoveryEvidence={jest.fn(async () => true)}
      onSavePrintedTotal={onSavePrintedTotal}
      onSavePurchaseDate={jest.fn(async () => {})}
      onSaveReviewedAmount={jest.fn(async () => {})}
      onSaveReviewedQuantity={jest.fn(async () => true)}
      onDecideDuplicate={jest.fn()}
      onRecoverConfirmation={jest.fn()}
      onConfirmPurchase={onConfirmPurchase}
      onRefreshReview={onRefreshReview}
      onRestoreSource={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText(/Saved offline review\./)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Confirm 1 ready line" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Save purchase date" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Save printed total" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Restore receipt image" })).toBeDisabled();
  expect(screen.getByRole("button", { name: /Hide product matching/ })).toBeDisabled();
  expect(screen.getByLabelText("Purchase date and time").props.editable).toBe(false);
  expect(screen.getByLabelText("Printed receipt total").props.editable).toBe(false);
  expect(screen.getByRole("button", { name: "Back to Kitchen" })).toBeEnabled();
  const refresh = screen.getByRole("button", { name: "Refresh receipt from server" });
  expect(refresh).toBeEnabled();
  fireEvent.press(refresh);
  expect(onRefreshReview).toHaveBeenCalledTimes(1);
  expect(onSavePrintedTotal).not.toHaveBeenCalled();
  expect(onConfirmPurchase).not.toHaveBeenCalled();
});

test("receipt review renders and saves a missing printed total before final completion", () => {
  const onSavePrintedTotal = jest.fn(async () => {});
  const draft = readyReceiptDraft();
  draft.printedTotal = null;

  render(
    <ReceiptReviewScreen
      draft={draft}
      sourceUri="file:///receipt.jpg"
      sourceAvailable
      busy={false}
      savedOffline={false}
      error={null}
      productOptions={[]}
      showProductMatching={false}
      matchingLineId={null}
      productSearch=""
      productDetail={null}
      recoveryPhotos={[]}
      recoveryUpload={null}
      confirmationNeedsRecovery={false}
      onToggleProductMatching={jest.fn()}
      onProductSearchChange={jest.fn()}
      onToggleMatch={jest.fn()}
      onCreateProduct={jest.fn()}
      onCreateGenericProduct={jest.fn()}
      onMatchProduct={jest.fn()}
      onRejectProduct={jest.fn()}
      onBarcodeLookup={jest.fn(async () => {})}
      onSearchExternal={jest.fn(async () => [])}
      onChooseExternal={jest.fn()}
      onImportExternalForRecovery={jest.fn(async () => null)}
      onOpenProductDetail={jest.fn()}
      onChooseRecoveryPhoto={jest.fn()}
      onTakeRecoveryPhoto={jest.fn()}
      onRetryRecoveryUpload={jest.fn(async () => true)}
      onRefreshRecoveryEvidence={jest.fn(async () => true)}
      onPollRecoveryEvidence={jest.fn(async () => true)}
      onRetryRecoveryDetection={jest.fn(async () => true)}
      onAssignRecoveryEvidence={jest.fn(async () => true)}
      onRejectRecoveryEvidence={jest.fn(async () => true)}
      onSavePrintedTotal={onSavePrintedTotal}
      onSavePurchaseDate={jest.fn(async () => {})}
      onSaveReviewedAmount={jest.fn(async () => {})}
      onSaveReviewedQuantity={jest.fn(async () => true)}
      onDecideDuplicate={jest.fn()}
      onRecoverConfirmation={jest.fn()}
      onConfirmPurchase={jest.fn()}
      onRefreshReview={jest.fn()}
      onRestoreSource={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText("Test Market · total unknown")).toBeTruthy();
  expect(screen.getByText("Unknown")).toBeTruthy();
  expect(screen.getByText("Enter the amount printed beside the receipt total before completing the receipt.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Enter printed total to finish" })).toBeDisabled();

  fireEvent.changeText(screen.getByLabelText("Printed receipt total"), "5,001");
  expect(screen.getByRole("button", { name: "Save printed total" })).toBeDisabled();

  fireEvent.changeText(screen.getByLabelText("Printed receipt total"), "5,00");
  fireEvent.press(screen.getByRole("button", { name: "Save printed total" }));
  expect(onSavePrintedTotal).toHaveBeenCalledWith(500, 4);
});

test("receipt review offers source recovery instead of rendering a broken retained image", () => {
  const onRestoreSource = jest.fn();
  render(
    <ReceiptReviewScreen
      draft={readyReceiptDraft()}
      sourceUri={receiptSessionForRender("review").source_uri}
      sourceAvailable={false}
      busy={false}
      savedOffline={false}
      error={null}
      productOptions={[]}
      showProductMatching={false}
      matchingLineId={null}
      productSearch=""
      productDetail={null}
      recoveryPhotos={[]}
      recoveryUpload={null}
      confirmationNeedsRecovery={false}
      onToggleProductMatching={jest.fn()}
      onProductSearchChange={jest.fn()}
      onToggleMatch={jest.fn()}
      onCreateProduct={jest.fn()}
      onCreateGenericProduct={jest.fn()}
      onMatchProduct={jest.fn()}
      onRejectProduct={jest.fn()}
      onBarcodeLookup={jest.fn(async () => {})}
      onSearchExternal={jest.fn(async () => [])}
      onChooseExternal={jest.fn()}
      onImportExternalForRecovery={jest.fn(async () => null)}
      onOpenProductDetail={jest.fn()}
      onChooseRecoveryPhoto={jest.fn()}
      onTakeRecoveryPhoto={jest.fn()}
      onRetryRecoveryUpload={jest.fn(async () => true)}
      onRefreshRecoveryEvidence={jest.fn(async () => true)}
      onPollRecoveryEvidence={jest.fn(async () => true)}
      onRetryRecoveryDetection={jest.fn(async () => true)}
      onAssignRecoveryEvidence={jest.fn(async () => true)}
      onRejectRecoveryEvidence={jest.fn(async () => true)}
      onSavePrintedTotal={jest.fn(async () => {})}
      onSavePurchaseDate={jest.fn(async () => {})}
      onSaveReviewedAmount={jest.fn(async () => {})}
      onSaveReviewedQuantity={jest.fn(async () => true)}
      onDecideDuplicate={jest.fn()}
      onRecoverConfirmation={jest.fn()}
      onConfirmPurchase={jest.fn()}
      onRefreshReview={jest.fn()}
      onRestoreSource={onRestoreSource}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText("Receipt image is no longer available on this device.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Restore receipt image" }));
  expect(onRestoreSource).toHaveBeenCalledTimes(1);
});

function reviewScreenProps() {
  return {
    draft: readyReceiptDraft(),
    sourceUri: "file:///receipt.jpg",
    sourceAvailable: true,
    busy: false,
    savedOffline: false,
    error: null,
    productOptions: [],
    showProductMatching: false,
    matchingLineId: null,
    productSearch: "",
    productDetail: null,
    recoveryPhotos: [],
    recoveryUpload: null,
    confirmationNeedsRecovery: false,
    onToggleProductMatching: jest.fn(),
    onProductSearchChange: jest.fn(),
    onToggleMatch: jest.fn(),
    onCreateProduct: jest.fn(),
    onCreateGenericProduct: jest.fn(),
    onMatchProduct: jest.fn(),
    onRejectProduct: jest.fn(),
    onBarcodeLookup: jest.fn(async () => {}),
    onSearchExternal: jest.fn(async () => []),
    onChooseExternal: jest.fn(),
    onImportExternalForRecovery: jest.fn(async () => null),
    onOpenProductDetail: jest.fn(),
    onChooseRecoveryPhoto: jest.fn(),
    onTakeRecoveryPhoto: jest.fn(),
    onRetryRecoveryUpload: jest.fn(async () => true),
    onRefreshRecoveryEvidence: jest.fn(async () => true),
    onPollRecoveryEvidence: jest.fn(async () => true),
    onRetryRecoveryDetection: jest.fn(async () => true),
    onAssignRecoveryEvidence: jest.fn(async () => true),
    onRejectRecoveryEvidence: jest.fn(async () => true),
    onSaveReviewedAmount: jest.fn(async () => {}),
    onSaveReviewedQuantity: jest.fn(async () => true),
    onSavePrintedTotal: jest.fn(async () => {}),
    onSavePurchaseDate: jest.fn(async () => {}),
    onDecideDuplicate: jest.fn(),
    onRecoverConfirmation: jest.fn(),
    onConfirmPurchase: jest.fn(),
    onRefreshReview: jest.fn(),
    onRestoreSource: jest.fn(),
    onBack: jest.fn(),
  };
}

test("receipt review explains when a retailer match cannot be learned", () => {
  const props = reviewScreenProps();
  const view = render(<ReceiptReviewScreen {...props} draft={{ ...props.draft, storeName: "Unknown store" }} />);
  expect(screen.getByText(/The store is unknown.*search saved products or Open Food Facts/)).toBeTruthy();
  view.rerender(<ReceiptReviewScreen {...props} draft={{ ...props.draft, storeName: "Market" }} />);
  expect(screen.getByText(/reuse confirmed matches from this retailer/)).toBeTruthy();
  expect(screen.queryByText(/The store is unknown/)).toBeNull();
});

test("price evidence follows the first held row only after server reconciliation", async () => {
  const size = jest.spyOn(Image, "getSize").mockImplementation(async () => ({ width: 1000, height: 1600 }));
  const draft = readyReceiptDraft();
  draft.parser = { provider: "android-mlkit-latin", version: "android-column-review-v7" };
  const milk = { ...draft.lines[0]!, confidence: 0.2 };
  const bread = { ...milk, sequence: 2, id: "bread", rawText: "Bread" };
  draft.printedTotal = eur(398);
  draft.lines = [milk, bread];
  const props = { ...reviewScreenProps(), draft };
  const view = render(<ReceiptReviewScreen {...props} />);
  try {
    expect(screen.queryByText(/Check prices/)).toBeNull();
    expect(size).not.toHaveBeenCalled();
    const box = { page: 0, x: 0.1, y: 0.4, width: 0.3, height: 0.02 };
    const sourceRegion = { ...box, price: { ...box, x: 0.7, width: 0.1 } };
    const withBoxes = { ...draft, lines: [{ ...milk, sourceRegion }, { ...bread, sourceRegion }] };
    await act(async () => view.rerender(<ReceiptReviewScreen {...props} draft={withBoxes} />));
    expect(screen.getByText("Row 1 · 2 left to check")).toBeTruthy();
    fireEvent.press(screen.getByRole("button", { name: "Check prices · 2 left" }));
    expect(props.onSaveReviewedAmount).not.toHaveBeenCalled();
    fireEvent.press(screen.getByRole("button", { name: "Save Whole milk amount" }));
    expect(props.onSaveReviewedAmount).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Row 1 · 2 left to check")).toBeTruthy();
    const next = { ...withBoxes, reviewRevision: 2,
      lines: [{ ...withBoxes.lines[0]!, confidence: 1 }, withBoxes.lines[1]!] };
    view.rerender(<ReceiptReviewScreen {...props} draft={next} />);
    expect(screen.getByText("Row 2 · 1 left to check")).toBeTruthy();
    expect(size).toHaveBeenCalledTimes(1);
    view.rerender(<ReceiptReviewScreen {...props} draft={next} sourceAvailable={false} />);
    expect(screen.queryByText(/Check prices/)).toBeNull();
    expect(props.onConfirmPurchase).not.toHaveBeenCalled();
  } finally { size.mockRestore(); }
});

test("receipt review polls while visible, pauses in background, and stops on completion or unmount", async () => {
  jest.useFakeTimers({
    doNotFake: ["setImmediate", "clearImmediate", "queueMicrotask", "nextTick", "performance", "requestAnimationFrame", "cancelAnimationFrame"],
  });
  const listenerSpy = jest.spyOn(AppState, "addEventListener");
  const pollResolvers: Array<(succeeded: boolean) => void> = [];
  const onPollRecoveryEvidence = jest.fn((_signal?: AbortSignal) => new Promise<boolean>((resolve) => pollResolvers.push(resolve)));
  const pendingPhoto = {
    id: "photo-pending",
    clientPhotoId: "photo-pending",
    originalName: "packages.jpg",
    contentType: "image/jpeg",
    sizeBytes: 2400,
    sha256: "photo-hash",
    createdByMemberId: "member-a",
    createdAt: "2026-12-12T12:00:00.000Z",
    detection: { state: "in_progress" as const },
    candidates: [],
  };
  const props = { ...reviewScreenProps(), recoveryPhotos: [pendingPhoto], onPollRecoveryEvidence };
  let mounted: ReturnType<typeof render> | undefined;
  let pendingView: ReturnType<typeof render> | undefined;
  try {
    mounted = render(<ReceiptReviewScreen {...props} />);
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(1);
    const firstSignal = onPollRecoveryEvidence.mock.calls[0]?.[0];
    expect(firstSignal?.aborted).toBe(false);

    const onChange = listenerSpy.mock.calls.find(([event]) => event === "change")?.[1];
    expect(onChange).toBeDefined();
    await act(async () => { onChange?.("background"); });
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => { jest.advanceTimersByTime(60000); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(1);

    await act(async () => {
      pollResolvers.shift()?.(true);
      await Promise.resolve();
    });
    await act(async () => { jest.advanceTimersByTime(60000); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(1);

    await act(async () => { onChange?.("active"); });
    await act(async () => { jest.advanceTimersByTime(999); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(1);
    await act(async () => { jest.advanceTimersByTime(1); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(2);

    await act(async () => {
      pollResolvers.shift()?.(false);
      await Promise.resolve();
    });
    await act(async () => { jest.advanceTimersByTime(9999); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(2);
    await act(async () => { jest.advanceTimersByTime(1); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(3);

    await act(async () => {
      pollResolvers.shift()?.(true);
      await Promise.resolve();
    });
    await act(async () => { jest.advanceTimersByTime(4999); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(3);
    await act(async () => { jest.advanceTimersByTime(1); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(4);

    await act(async () => {
      pollResolvers.shift()?.(true);
      await Promise.resolve();
    });
    mounted.rerender(<ReceiptReviewScreen {...props} recoveryPhotos={[{ ...pendingPhoto, detection: { state: "completed" as const } }]} />);
    await act(async () => { jest.advanceTimersByTime(60000); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(4);

    pendingView = render(<ReceiptReviewScreen {...props} />);
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(5);
    const pendingSignal = onPollRecoveryEvidence.mock.calls[4]?.[0];
    expect(pendingSignal?.aborted).toBe(false);
    const pendingResolver = pollResolvers.shift();
    expect(pendingResolver).toBeDefined();
    await act(async () => { pendingView?.unmount(); });
    expect(pendingSignal?.aborted).toBe(true);
    pendingView = undefined;
    await act(async () => {
      pendingResolver?.(false);
      await Promise.resolve();
      jest.advanceTimersByTime(60000);
    });
    expect(onPollRecoveryEvidence).toHaveBeenCalledTimes(5);
    expect(pollResolvers).toHaveLength(0);
    await act(async () => { mounted?.unmount(); });
    mounted = undefined;
  } finally {
    pendingView?.unmount();
    mounted?.unmount();
    // AppState.addEventListener is a pre-existing React Native Jest mock.
    // Clearing its calls preserves the mock implementation that returns a subscription.
    listenerSpy.mockClear();
    jest.useRealTimers();
  }
});

test("stocktake shows the exact session scope after opening or resuming", () => {
  const session = openStocktake();
  const props = {
    analysis: null,
    openableLotIds: [],
    input: "",
    busy: false,
    message: null,
    error: null,
    onInputChange: jest.fn(),
    onReviewItem: jest.fn(),
    onMarkOpened: jest.fn(),
    onOpenProductDetail: jest.fn(),
    onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(),
    onChooseObservation: jest.fn(),
    onTakeObservation: jest.fn(),
    onApply: jest.fn(),
    onCancel: jest.fn(),
    onBack: jest.fn(),
  };

  const view = render(<StocktakeScreen {...props} stocktake={{ ...session, locationScope: "Fridge" }} />);
  expect(screen.getByText("Scope · Fridge")).toBeTruthy();
  expect(screen.getByLabelText("Stocktake scope: Fridge")).toBeTruthy();

  view.rerender(<StocktakeScreen {...props} stocktake={{ ...session, locationScope: "fridge" }} />);
  expect(screen.queryByText("Scope · Fridge")).toBeNull();
  expect(screen.getByText("Scope · fridge")).toBeTruthy();

  view.rerender(<StocktakeScreen {...props} stocktake={session} />);
  expect(screen.getByText("Scope · Whole pantry")).toBeTruthy();
  expect(screen.getByLabelText("Stocktake scope: Whole pantry")).toBeTruthy();
  expect(props.onApply).not.toHaveBeenCalled();
});

test("stocktake revises counted and skipped items without losing the next unseen item", () => {
  const first = { ...openStocktake().items[0]!, state: "counted" as const, countedRemaining: 2 };
  const skipped = {
    ...first,
    id: "item-bread",
    lotId: "lot-bread",
    productId: "product-bread",
    displayName: "Bread",
    state: "skipped" as const,
    countedRemaining: undefined,
  };
  const unseen = { ...first, id: "item-cheese", displayName: "Cheese", state: "unseen" as const, countedRemaining: undefined };
  const stocktake = { ...openStocktake(), items: [first, skipped, unseen] };
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const props = {
    stocktake, analysis: null, openableLotIds: [], input: "7", busy: false,
    message: null, error: null, onInputChange, onReviewItem,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onApply: jest.fn(), onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);

  expect(screen.getByText("Check next item")).toBeTruthy();
  expect(screen.getByText("Cheese")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Revise Bread review" }));
  expect(onInputChange).not.toHaveBeenCalled();
  expect(screen.getByText("Revise reviewed item")).toBeTruthy();
  expect(screen.getByText("Previous review · Skipped (quantity unchanged)")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save revised count" })).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("Actual remaining quantity for Bread"), "1,5");
  expect(onInputChange).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Save revised count" }));
  expect(onReviewItem).toHaveBeenLastCalledWith(skipped, "count", 1.5);
  expect(screen.getByText("Check next item")).toBeTruthy();
  expect(screen.getByText("Cheese")).toBeTruthy();
  expect(screen.getByLabelText("Actual remaining quantity for Cheese").props.value).toBe("7");

  fireEvent.press(screen.getByRole("button", { name: "Revise Whole milk review" }));
  expect(screen.getByLabelText("Actual remaining quantity for Whole milk").props.value).toBe("2");
  expect(screen.getByText("Previous review · 2×")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Skip this item" }));
  expect(onReviewItem).toHaveBeenLastCalledWith(first, "skip");
  expect(onReviewItem).toHaveBeenCalledTimes(2);

  fireEvent.press(screen.getByRole("button", { name: "Revise Bread review" }));
  fireEvent.press(screen.getByRole("button", { name: "Cancel revision" }));
  expect(onInputChange).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Actual remaining quantity for Cheese").props.value).toBe("7");
  expect(onReviewItem).toHaveBeenCalledTimes(2);
});

test("completed stocktake withholds apply during revision and restores it on cancel", () => {
  const counted = { ...openStocktake().items[0]!, state: "counted" as const, countedRemaining: 2 };
  const stocktake = { ...openStocktake(), items: [counted] };
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const onApply = jest.fn();
  const props = {
    stocktake, analysis: null, openableLotIds: [], input: "", busy: false,
    message: null, error: null, onInputChange, onReviewItem,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onApply, onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);
  expect(screen.getByRole("button", { name: "Apply 1 correction" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Revise Whole milk review" }));
  expect(screen.queryByRole("button", { name: "Apply 1 correction" })).toBeNull();
  expect(screen.getByLabelText("Actual remaining quantity for Whole milk").props.value).toBe("2");
  view.rerender(<StocktakeScreen {...props} input="2" busy />);
  expect(screen.getByRole("button", { name: "Save revised count" })).toBeDisabled();
  view.rerender(<StocktakeScreen {...props} input="2" />);
  fireEvent.press(screen.getByRole("button", { name: "Cancel revision" }));
  expect(screen.getByRole("button", { name: "Apply 1 correction" })).toBeTruthy();
  expect(onInputChange).not.toHaveBeenCalled();
  expect(onReviewItem).not.toHaveBeenCalled();
  expect(onApply).not.toHaveBeenCalled();
});

test("scrolls counted and skipped stocktake revisions into view after selection", () => {
  const base = openStocktake();
  const current = {
    ...base.items[0]!,
    id: "item-next",
    lotId: "lot-next",
    displayName: "Bread",
    state: "unseen" as const,
  };
  const counted = {
    ...base.items[0]!,
    id: "item-counted",
    lotId: "lot-counted",
    displayName: "Whole milk",
    state: "counted" as const,
    countedRemaining: 2,
  };
  const skipped = {
    ...base.items[0]!,
    id: "item-skipped",
    lotId: "lot-skipped",
    displayName: "Oranges",
    state: "skipped" as const,
  };
  const stocktake = { ...base, items: [current, counted, skipped] };
  const scrollTo = jest.spyOn(ScrollView.prototype, "scrollTo").mockImplementation(() => undefined);
  try {
    render(<StocktakeScreen
      stocktake={stocktake}
      analysis={null}
      openableLotIds={[]}
      input=""
      busy={false}
      message={null}
      error={null}
      onInputChange={jest.fn()}
      onReviewItem={jest.fn()}
      onMarkOpened={jest.fn()}
      onOpenProductDetail={jest.fn()}
      onAnalyzePhotos={jest.fn()}
      onResolveBarcode={jest.fn()}
      onChooseObservation={jest.fn()}
      onTakeObservation={jest.fn()}
      onApply={jest.fn()}
      onCancel={jest.fn()}
      onBack={jest.fn()}
    />);

    fireEvent(screen.getByTestId("stocktake-current-item-card"), "layout", {
      nativeEvent: { layout: { x: 0, y: 1_200, width: 648, height: 300 } },
    });
    fireEvent.press(screen.getByRole("button", { name: "Revise Whole milk review" }));
    expect(scrollTo).not.toHaveBeenCalled();
    fireEvent(screen.getByTestId("stocktake-current-item-card"), "layout", {
      nativeEvent: { layout: { x: 0, y: 1_800, width: 648, height: 300 } },
    });
    expect(scrollTo).toHaveBeenNthCalledWith(1, { y: 1_728, animated: true });
    expect(screen.getByLabelText("Actual remaining quantity for Whole milk").props.value).toBe("2");

    fireEvent.press(screen.getByRole("button", { name: "Cancel revision" }));
    fireEvent.press(screen.getByRole("button", { name: "Revise Oranges review" }));

    expect(scrollTo).toHaveBeenCalledTimes(1);
    fireEvent(screen.getByTestId("stocktake-current-item-card"), "layout", {
      nativeEvent: { layout: { x: 0, y: 2_400, width: 648, height: 300 } },
    });
    expect(scrollTo).toHaveBeenNthCalledWith(2, { y: 2_328, animated: true });
    expect(screen.getByLabelText("Actual remaining quantity for Oranges").props.value).toBe("");
    expect(screen.getByText("Previous review · Skipped (quantity unchanged)")).toBeTruthy();
  } finally {
    scrollTo.mockRestore();
  }
});

test("stocktake can count an unchecked lot out of order without reusing another lot's draft", () => {
  const first = { ...openStocktake().items[0]!, location: "Fridge" };
  const bread = { ...first, id: "item-bread", lotId: "lot-bread", displayName: "Bread", location: "fridge" };
  const eggs = { ...first, id: "item-eggs", lotId: "lot-eggs", displayName: "Eggs", location: undefined };
  const stocktake = { ...openStocktake(), items: [first, bread, eggs] };
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const props = {
    stocktake, analysis: null, openableLotIds: [], busy: false,
    message: null, error: null, onInputChange, onReviewItem,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onApply: jest.fn(), onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} input="9" />);

  fireEvent.press(screen.getByRole("button", { name: "Choose another unchecked item" }));
  expect(screen.getByText(/Switching clears any unsaved quantity/)).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Search unchecked stocktake items"), "fridge");
  expect(screen.getByRole("button", { name: /Check lot 2 · Bread · fridge/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Check lot 3 · Eggs/ })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: /Check lot 2 · Bread · fridge/ }));
  expect(onInputChange).toHaveBeenLastCalledWith("");
  expect(onReviewItem).not.toHaveBeenCalled();

  view.rerender(<StocktakeScreen {...props} input="" />);
  expect(screen.getByLabelText("Actual remaining quantity for Bread").props.value).toBe("");
  expect(screen.queryByRole("button", { name: "Hide unchecked items" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Confirm expected" }));
  expect(onReviewItem).toHaveBeenCalledWith(bread, "count", bread.expectedRemaining);

  const savedBread = { ...bread, state: "counted" as const, countedRemaining: bread.expectedRemaining };
  view.rerender(<StocktakeScreen {...props} input="" stocktake={{ ...stocktake, items: [first, savedBread, eggs] }} />);
  expect(screen.getByLabelText("Actual remaining quantity for Whole milk")).toBeTruthy();
  view.rerender(<StocktakeScreen {...props} input="" stocktake={{ ...stocktake, id: "another-stocktake" }} />);
  expect(screen.getByLabelText("Actual remaining quantity for Whole milk")).toBeTruthy();
});

test("stocktake unchecked-lot picker limits its list and searches beyond the first eight", () => {
  const first = openStocktake().items[0]!;
  const items = [first, ...Array.from({ length: 11 }, (_, index) => ({
    ...first,
    id: `item-${index + 2}`,
    lotId: `lot-${index + 2}`,
    displayName: `Shelf item ${index + 2}`,
    location: index === 10 ? "Cellar" : "Pantry",
  }))];
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const props = {
    stocktake: { ...openStocktake(), items }, analysis: null, openableLotIds: [], input: "",
    busy: false, message: null, error: null, onInputChange, onReviewItem,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onApply: jest.fn(), onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);
  fireEvent.press(screen.getByRole("button", { name: "Choose another unchecked item" }));
  expect(screen.getByText("Showing the first 8 matches. Search to find other unchecked lots.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Check lot 12 · Shelf item 12/ })).toBeNull();
  fireEvent.changeText(screen.getByLabelText("Search unchecked stocktake items"), "cellar");
  expect(screen.getByText("1 other unchecked lot match")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Check lot 12 · Shelf item 12 · Cellar/ })).toBeTruthy();

  view.rerender(<StocktakeScreen {...props} busy />);
  expect(screen.getByRole("button", { name: /Check lot 12 · Shelf item 12 · Cellar/ })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: /Check lot 12 · Shelf item 12 · Cellar/ }));
  expect(onInputChange).not.toHaveBeenCalled();
  expect(onReviewItem).not.toHaveBeenCalled();
});

test("stocktake validates the rendered count input before dispatching review actions", () => {
  const stocktake = openStocktake();
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const onAnalyzePhotos = jest.fn();
  const onChooseObservation = jest.fn();
  const onTakeObservation = jest.fn();
  const onBack = jest.fn();
  const onCancel = jest.fn();
  const commonProps = {
    stocktake,
    analysis: null,
    openableLotIds: [],
    busy: false,
    message: null,
    error: null,
    onInputChange,
    onReviewItem,
    onMarkOpened: jest.fn(),
    onOpenProductDetail: jest.fn(),
    onAnalyzePhotos,
    onResolveBarcode: jest.fn(),
    onChooseObservation,
    onTakeObservation,
    onApply: jest.fn(),
    onCancel,
    onBack,
  };
  const view = render(<StocktakeScreen {...commonProps} input="" />);

  const quantityInput = screen.getByLabelText("Actual remaining quantity for Whole milk");
  expect(screen.getByRole("button", { name: "Save count" })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Confirm expected" }));
  expect(onReviewItem).toHaveBeenCalledWith(stocktake.items[0], "count", 3);
  fireEvent.changeText(quantityInput, "2");
  expect(onInputChange).toHaveBeenCalledWith("2");

  view.rerender(<StocktakeScreen {...commonProps} input="2" />);
  fireEvent.press(screen.getByRole("button", { name: "Save count" }));
  expect(screen.getByRole("button", { name: "Package" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Barcode" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Overview" }).props.accessibilityState?.selected).toBe(true);
  fireEvent.press(screen.getByRole("button", { name: "Label" }));
  expect(screen.getByRole("button", { name: "Label" }).props.accessibilityState?.selected).toBe(true);
  expect(screen.getByRole("button", { name: "Overview" }).props.accessibilityState?.selected).toBe(false);
  fireEvent.press(screen.getByRole("button", { name: "Take stocktake photo" }));
  fireEvent.press(screen.getByRole("button", { name: "Choose stocktake photo" }));
  fireEvent.press(screen.getByRole("button", { name: "Back to Kitchen" }));
  fireEvent.press(screen.getByRole("button", { name: "Cancel stocktake" }));
  expect(onReviewItem).toHaveBeenCalledWith(stocktake.items[0], "count");
  expect(onAnalyzePhotos).not.toHaveBeenCalled();
  expect(onTakeObservation).toHaveBeenCalledWith("label");
  expect(onChooseObservation).toHaveBeenCalledWith("label");
  expect(onBack).toHaveBeenCalledTimes(1);
  expect(onCancel).toHaveBeenCalledTimes(1);
});

test("stocktake presents photo proposals and lets follow-ups capture the requested view directly", () => {
  const stocktake = {
    ...openStocktake(),
    observations: [{
      id: "observation-overview",
      viewType: "overview" as const,
      contentType: "image/jpeg" as const,
      sizeBytes: 1024,
      capturedAt: "2026-11-27T12:00:00.000Z",
      createdAt: "2026-11-27T12:00:01.000Z",
    }],
  };
  const onAnalyzePhotos = jest.fn();
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const onMarkOpened = jest.fn();
  const onOpenProductDetail = jest.fn();
  const onResolveBarcode = jest.fn(async () => undefined);
  const onChooseObservation = jest.fn();
  const onTakeObservation = jest.fn();
  render(
    <StocktakeScreen
      stocktake={stocktake}
      analysis={{
        proposals: [{
          proposalId: "proposal-milk",
          displayName: "Whole milk carton",
          stocktakeItemId: "item-milk",
          productId: "product-milk",
          barcode: "4006381333931",
          packageState: "opened",
          quantity: { status: "estimated", value: 2, unit: "piece" },
          confidence: 0.82,
          evidenceObservationIds: ["observation-overview"],
          labelFacts: [{
            fieldName: "variant",
            value: "Whole milk 3.5%",
            confidence: 0.93,
            evidenceObservationId: "observation-overview",
          }],
        }, {
          proposalId: "proposal-milk-weight",
          displayName: "Whole milk weight",
          stocktakeItemId: "item-milk",
          packageState: "opened",
          quantity: { status: "observed", value: 250, unit: "g" },
          confidence: 0.71,
          evidenceObservationIds: ["observation-overview"],
        }, {
          proposalId: "proposal-milk-unknown",
          displayName: "Whole milk presence",
          stocktakeItemId: "item-milk",
          packageState: "opened",
          quantity: { status: "unknown" },
          confidence: 0.65,
          evidenceObservationIds: ["observation-overview"],
        }],
        followUps: [{
          requestId: "follow-up-barcode",
          viewType: "barcode",
          prompt: "Capture the barcode side of the carton.",
          relatedProposalIds: ["proposal-milk"],
        }],
      }}
      openableLotIds={["lot-milk"]}
      input=""
      busy={false}
      message={null}
      error={null}
      onInputChange={onInputChange}
      onReviewItem={onReviewItem}
      onMarkOpened={onMarkOpened}
      onOpenProductDetail={onOpenProductDetail}
      onAnalyzePhotos={onAnalyzePhotos}
      onResolveBarcode={onResolveBarcode}
      onChooseObservation={onChooseObservation}
      onTakeObservation={onTakeObservation}
      onApply={jest.fn()}
      onCancel={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  fireEvent.press(screen.getByRole("button", { name: "Analyze photos" }));
  expect(onAnalyzePhotos).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Whole milk carton")).toBeTruthy();
  expect(screen.getAllByText("Matched lot · Whole milk")).toHaveLength(3);
  expect(screen.getAllByText("Package · Opened")).toHaveLength(3);
  expect(screen.getByText("Quantity · 2× · estimated")).toBeTruthy();
  expect(screen.getByText("Confidence · 82%")).toBeTruthy();
  expect(screen.getByText("Barcode · 4006381333931")).toBeTruthy();
  expect(screen.getByText("Label · variant · Whole milk 3.5% · 93%")).toBeTruthy();
  expect(screen.getByText("Capture the barcode side of the carton.")).toBeTruthy();
  expect(screen.getByText("Related · Whole milk carton")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: /^Use .* (count|estimate)$/ })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Mark Whole milk opened" })).toHaveLength(1);
  fireEvent.press(screen.getByRole("button", { name: "Use 2× estimate" }));
  expect(onInputChange).toHaveBeenCalledWith("2");
  expect(onReviewItem).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Mark Whole milk opened" }));
  expect(onMarkOpened).toHaveBeenCalledWith(stocktake.items[0]);
  expect(onReviewItem).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "View product facts" }));
  expect(onOpenProductDetail).toHaveBeenCalledWith("product-milk");

  fireEvent.press(screen.getByRole("button", { name: "Scan barcode" }));
  const barcodeCamera = screen.getByTestId("barcode-camera");
  fireEvent(barcodeCamera, "barcodeScanned", { data: " 5410126262025 ", type: "ean13" });
  expect(onResolveBarcode).toHaveBeenCalledWith(
    "follow-up-barcode",
    "proposal-milk",
    "5410126262025",
    undefined,
  );
  expect(screen.queryByTestId("barcode-camera")).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Take Barcode photo" }));
  expect(onTakeObservation).toHaveBeenCalledWith("barcode", true);
  fireEvent.press(screen.getByRole("button", { name: "Choose Barcode photo" }));
  expect(onChooseObservation).toHaveBeenCalledWith("barcode", true);
});

test("stocktake photo quantity requires explicit save before a durable item update", async () => {
  const stocktake = openStocktake();
  let input = "";
  const enqueued: Array<{ operationId: string; kind: string; payload: Record<string, unknown> }> = [];
  const workflowRuntime: StocktakeWorkflowRuntime<OutboxRecord> = {
    unresolvedRows: async () => [],
    enqueue: async (operation) => {
      enqueued.push(operation);
      return {
        operation_id: operation.operationId,
        kind: operation.kind,
        payload_json: JSON.stringify(operation.payload),
        payload_hash: `hash:${operation.operationId}`,
        event_at: "2026-11-28T08:00:00.000Z",
        state: "pending",
        attempts: 0,
        last_error: null,
      };
    },
    replayThrough: async () => null,
    getOperation: async () => null,
    refreshLocal: async () => undefined,
    refreshFailed: async () => undefined,
    refreshOpenStocktakeCache: async () => undefined,
    nextOperationId: (prefix) => `${prefix}-photo-1`,
  };
  const workflow = createStocktakeWorkflow(workflowRuntime);
  const setInput = (value: string) => {
    input = value;
  };
  const actionsRuntime: StocktakeActionsRuntime = {
    runBusy: async (work) => {
      await work();
      return true;
    },
    currentStocktake: () => stocktake,
    stocktakeInput: () => input,
    parseCount: parseStocktakeCount,
    workflow,
    refreshRemote: async () => undefined,
    setStocktake: () => undefined,
    setStocktakeInput: setInput,
    setScreen: () => undefined,
    setMessage: () => undefined,
    setError: (error) => {
      throw new Error(error);
    },
  };
  const actions = createStocktakeActions(actionsRuntime);
  let reviewItemPromise: Promise<void> | null = null;
  const commonProps: Omit<Parameters<typeof StocktakeScreen>[0], "input"> = {
    stocktake,
    analysis: {
      proposals: [{
        proposalId: "proposal-milk-photo-count",
        displayName: "Whole milk carton",
        stocktakeItemId: "item-milk",
        packageState: "sealed",
        quantity: { status: "estimated", value: 2, unit: "piece" },
        confidence: 0.9,
        evidenceObservationIds: ["observation-overview"],
      }],
      followUps: [],
    },
    openableLotIds: [],
    busy: false,
    message: null,
    error: null,
    onInputChange: setInput,
    onReviewItem: (item, action) => { reviewItemPromise = actions.reviewItem(item, action); },
    onMarkOpened: jest.fn(),
    onOpenProductDetail: jest.fn(),
    onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(),
    onChooseObservation: jest.fn(),
    onTakeObservation: jest.fn(),
    onApply: jest.fn(),
    onCancel: jest.fn(),
    onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...commonProps} input={input} />);

  fireEvent.press(screen.getByRole("button", { name: "Use 2× estimate" }));
  expect(input).toBe("2");
  expect(enqueued).toHaveLength(0);

  view.rerender(<StocktakeScreen {...commonProps} input={input} />);
  fireEvent.press(screen.getByRole("button", { name: "Save count" }));

  if (!reviewItemPromise) throw new Error("Saving the photo count did not dispatch the stocktake review action");
  await reviewItemPromise;
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]).toEqual({
    operationId: "stocktake-item-photo-1",
    kind: "stocktake_item_update",
    payload: {
      sessionId: "stocktake-rendered",
      itemId: "item-milk",
      action: "count",
      countedRemaining: 2,
      expectedState: "unseen",
    },
  });
});

test("stocktake withholds photo-count prefill while compatible quantities still conflict", () => {
  const stocktake = openStocktake();
  render(
    <StocktakeScreen
      stocktake={stocktake}
      analysis={{
        proposals: [{
          proposalId: "proposal-milk-one",
          displayName: "Whole milk first view",
          stocktakeItemId: "item-milk",
          packageState: "opened",
          quantity: { status: "observed", value: 1, unit: "piece" },
          confidence: 0.87,
          evidenceObservationIds: ["observation-overview"],
        }, {
          proposalId: "proposal-milk-two",
          displayName: "Whole milk second view",
          stocktakeItemId: "item-milk",
          packageState: "opened",
          quantity: { status: "estimated", value: 2, unit: "piece" },
          confidence: 0.73,
          evidenceObservationIds: ["observation-package"],
        }],
        followUps: [],
      }}
      openableLotIds={[]}
      input=""
      busy={false}
      message={null}
      error={null}
      onInputChange={jest.fn()}
      onReviewItem={jest.fn()}
      onMarkOpened={jest.fn()}
      onOpenProductDetail={jest.fn()}
      onAnalyzePhotos={jest.fn()}
      onResolveBarcode={jest.fn()}
      onChooseObservation={jest.fn()}
      onTakeObservation={jest.fn()}
      onApply={jest.fn()}
      onCancel={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText(
    "Multiple photo quantities disagree for Whole milk. Review them or capture another view before using a photo count.",
  )).toBeTruthy();
  expect(screen.queryAllByRole("button", { name: /^Use .* (count|estimate)$/ })).toHaveLength(0);
});


test("manual intake validates editable evidence and submits decimal-comma quantities and amounts", () => {
  const onSubmitManual = jest.fn();
  const onRetryManual = jest.fn();
  const props = { sourceAvailable: false, busy: false, databaseReady: true, message: null, error: null,
    onAnalyze: jest.fn(), onSubmitManual, onRetryManual, onTakePhoto: jest.fn(), onChooseImage: jest.fn(), onRestoreSource: jest.fn(), onBack: jest.fn() };
  const view = render(<ReceiptIntakeScreen {...props} session={null} />);
  fireEvent.press(screen.getByRole("button", { name: "Enter purchase manually" }));
  fireEvent.press(screen.getByRole("button", { name: "Review manual purchase" }));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(onSubmitManual).not.toHaveBeenCalled();
  fireEvent.changeText(screen.getByLabelText("Store name"), " Market ");
  fireEvent.changeText(screen.getByLabelText("Purchase date and time"), "2026-12-02 10:15");
  fireEvent.changeText(screen.getByLabelText("Paid total"), "3,99");
  fireEvent.changeText(screen.getByLabelText("Item 1 name"), "Apples");
  fireEvent.changeText(screen.getByLabelText("Item 1 quantity"), "0,75");
  fireEvent.press(screen.getByRole("button", { name: "Item 1 unit kg" }));
  fireEvent.changeText(screen.getByLabelText("Item 1 paid amount"), "3,99");
  fireEvent.press(screen.getByRole("button", { name: "Add item" }));
  fireEvent.press(screen.getByRole("button", { name: "Remove item 2" }));
  fireEvent.press(screen.getByRole("button", { name: "Review manual purchase" }));
  expect(onSubmitManual).toHaveBeenCalledWith({ storeName: "Market", purchasedAt: new Date("2026-12-02T10:15").toISOString(),
    printedTotalMinor: 399, lines: [{ label: "Apples", quantity: { value: 0.75, unit: "kg" }, paidMinor: 399 }] });
  view.rerender(<ReceiptIntakeScreen {...props} session={{ ...receiptSessionForRender(), source_uri: "manual:purchase", source_name: "Manual purchase", server_draft_id: null }} />);
  expect(screen.queryByRole("button", { name: "Restore receipt image" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Retry manual purchase" }));
  expect(onRetryManual).toHaveBeenCalledTimes(1);
  view.rerender(<ReceiptIntakeScreen {...props} session={{ ...receiptSessionForRender(), source_uri: "manual:purchase", source_name: "Manual purchase", server_draft_id: "draft-manual" }} />);
  expect(screen.getByRole("button", { name: "Continue manual purchase review" })).toBeTruthy();
});

test("quantity editor preserves its revision and input through unsuccessful saves", async () => {
  const line = readyReceiptDraft().lines[0]!;
  const save = jest.fn(async () => false);
  const props = { line, reviewRevision: 1, onSave: save };
  const { rerender } = render(<ReceiptQuantityEditor {...props} />);
  fireEvent.press(screen.getByLabelText("Correct quantity for Whole milk"));
  expect(screen.getByLabelText("Save quantity for Whole milk")).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("Acquired quantity for Whole milk"), "1,5");
  expect(screen.getByLabelText("Save quantity for Whole milk")).toBeDisabled();
  fireEvent.press(screen.getByLabelText("Acquired quantity for Whole milk unit kg"));
  rerender(<ReceiptQuantityEditor {...props} reviewRevision={2} />);
  await act(async () => fireEvent.press(screen.getByLabelText("Save quantity for Whole milk")));
  expect(save).toHaveBeenCalledWith(line, { acquisitionQuantity: { value: 1.5, unit: "kg" }, packageQuantity: null }, 1);
  expect(screen.getByLabelText("Acquired quantity for Whole milk")).toHaveProp("value", "1,5");
  fireEvent.press(screen.getByLabelText("Cancel quantity correction"));
  fireEvent.press(screen.getByLabelText("Correct quantity for Whole milk"));
  fireEvent.changeText(screen.getByLabelText("Acquired quantity for Whole milk"), "2");
  fireEvent.press(screen.getByLabelText("Specify package size"));
  fireEvent.changeText(screen.getByLabelText("Size of one package for Whole milk"), "500");
  save.mockResolvedValueOnce(true);
  await act(async () => fireEvent.press(screen.getByLabelText("Save quantity for Whole milk")));
  expect(save).toHaveBeenLastCalledWith(line, { acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: { value: 500, unit: "g" } }, 2);
  expect(screen.queryByLabelText("Acquired quantity for Whole milk")).toBeNull();
  rerender(<ReceiptQuantityEditor {...props} line={{ ...line, confirmationState: "confirmed" }} />);
  expect(screen.queryByLabelText("Correct quantity for Whole milk")).toBeNull();
  rerender(<ReceiptQuantityEditor {...props} line={{ ...line, role: "deposit" }} />);
  expect(screen.queryByLabelText("Correct quantity for Whole milk")).toBeNull();
});

test("a late deposit crop cannot annotate a replacement receipt", async () => {
  const session = receiptSessionForRender();
  const observation = (text: string, left: number, top: number) => ({
    id: `${left}-${top}`, text, confidence: 1, elements: [],
    bounds: { left, top, right: left + 150, bottom: top + 40 },
    corners: [{ x: left, y: top }, { x: left + 150, y: top },
      { x: left + 150, y: top + 40 }, { x: left, y: top + 40 }],
  });
  const result = {
    engine: "mlkit-latin-bundled" as const, imageWidth: 1000, imageHeight: 1600,
    rotationDegrees: 0, coordinateSystem: "mlkit-image-pixels" as const,
    lines: [
      observation("EUR", 750, 300),
      observation("Pfandartikel", 100, 400), observation("0,25", 750, 400),
      observation("Pfardartikel", 100, 500), observation("0,25", 750, 500),
      observation("SUMME", 100, 700), observation("0,50", 750, 700),
    ],
  };
  let finish!: (value: string) => void;
  const check = jest.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
  const props = {
    onSubmitManual: jest.fn(), onRetryManual: jest.fn(), sourceAvailable: true,
    busy: false, databaseReady: true, message: null, error: null, onAnalyze: jest.fn(),
    onTakePhoto: jest.fn(), onChooseImage: jest.fn(), onRestoreSource: jest.fn(), onBack: jest.fn(),
    showLocalOcrQa: true, onPreviewLocalOcr: async () => result, onCheckLocalLabel: check,
  };
  const view = render(<ReceiptIntakeScreen {...props} session={session} />);
  fireEvent.press(screen.getByRole("button", { name: "Preview local OCR (QA)" }));
  await waitFor(() => expect(check).toHaveBeenCalledWith(session.source_uri, expect.any(Array)));
  view.rerender(<ReceiptIntakeScreen {...props} session={{ ...session, source_uri: "file:///replacement.jpg" }} />);
  await act(async () => finish("Pfandartikel"));
  expect(screen.queryByText(/Crop reads/)).toBeNull();
  expect(screen.queryByText(/provisional purchase lines/)).toBeNull();
  expect(props.onAnalyze).not.toHaveBeenCalled();
});

test("repeated prices require distinct loaded evidence and explicit checks on the current draft", async () => {
  const size = jest.spyOn(Image, "getSize").mockImplementation(async () => ({ width: 1000, height: 1600 }));
  const draft = readyReceiptDraft();
  draft.parser = { provider: "android-mlkit-latin", version: "android-column-review-v7" };
  draft.lines = ["Milk", "Bread", "Jam", "Deposit", "Tea"].map((rawText, i) => {
    const box = { page: 0, x: 0.1, y: 0.2 + i * 0.1, width: 0.3, height: 0.02 };
    return { ...draft.lines[0]!, id: rawText, rawText, sequence: i + 1,
      role: i === 3 ? "deposit" : "stock", confidence: i === 4 ? 1 : 0.2,
      sourceRegion: { ...box, price: { ...box, x: 0.7, width: 0.1 } } };
  });
  draft.printedTotal = eur(995);
  const props = { ...reviewScreenProps(), draft, onVerifyPrices: jest.fn(async () => true) };
  const button = (name: string | RegExp) => screen.getByRole("button", { name });
  const compare = "Compare repeated prices";
  const view = render(<ReceiptReviewScreen {...props} sourceAvailable={false} />);
  try {
    expect(screen.queryByText(compare)).toBeNull();
    view.rerender(<ReceiptReviewScreen {...props} savedOffline />);
    expect(screen.queryByText(compare)).toBeNull();
    const shared = draft.lines.map((line) => ({ ...line, sourceRegion: draft.lines[0]!.sourceRegion }));
    view.rerender(<ReceiptReviewScreen {...props} draft={{ ...draft, lines: shared }} />);
    expect(screen.queryByText(compare)).toBeNull();
    await act(async () => view.rerender(<ReceiptReviewScreen {...props} />));
    fireEvent.changeText(screen.getByLabelText("Amount for Milk"), "2,00");
    expect(screen.queryByText(compare)).toBeNull();
    fireEvent.changeText(screen.getByLabelText("Amount for Milk"), "1,99");
    fireEvent.press(button("Correct quantity for Tea"));
    expect(screen.queryByText(compare)).toBeNull();
    fireEvent.press(button("Cancel quantity correction"));
    async function openPrices() {
      await act(async () => fireEvent.press(button(compare)));
      expect(screen.queryByText("Back to prices")).toBeNull();
      for (const label of screen.getAllByText("Loading receipt image…")) {
        fireEvent(label, "layout", { nativeEvent: { layout: { width: 310 } } });
      }
      const boxes = screen.getAllByRole("checkbox");
      expect(boxes).toHaveLength(3);
      for (const box of boxes) expect(box.props.accessibilityState).toMatchObject({ checked: false, disabled: true });
      for (const image of screen.getAllByLabelText(/Receipt image for row/)) fireEvent(image, "load");
      return boxes;
    }
    const boxes = await openPrices();
    fireEvent.press(button("Enlarge price for row 2"));
    expect(screen.getByLabelText("Enlarged price for row 2")).toBeTruthy();
    expect(screen.getByLabelText("Receipt image for row 2, Bread")).toBeTruthy();
    expect(button("Verify 0 selected prices")).toBeDisabled();
    fireEvent.press(button("Hide enlarged price for row 2"));
    expect(screen.queryByLabelText("Enlarged price for row 2")).toBeNull();
    fireEvent.press(boxes[0]!);
    expect(button("Verify 1 selected prices")).toBeDisabled();
    fireEvent.press(boxes[1]!);
    fireEvent(screen.getByLabelText("Receipt image for row 2, Bread"), "error");
    expect(button("Verify 1 selected prices")).toBeDisabled();
    expect(boxes[1]).toBeDisabled();
    await act(async () => view.rerender(<ReceiptReviewScreen {...props} draft={{ ...draft, reviewRevision: 2 }} />));
    expect(screen.queryByRole("checkbox")).toBeNull();
    const fresh = await openPrices();
    fireEvent.press(fresh[2]!);
    fireEvent.press(fresh[1]!);
    fireEvent.press(fresh[1]!);
    fireEvent.press(fresh[0]!);
    expect(props.onVerifyPrices).not.toHaveBeenCalled();
    fireEvent.press(button("Verify 2 selected prices"));
    expect(props.onVerifyPrices).toHaveBeenCalledTimes(1);
    expect(props.onVerifyPrices).toHaveBeenCalledWith({
      draftId: draft.id, reviewRevision: 2, role: "stock", paidMinor: 199, lineIds: ["Milk", "Jam"],
    });
    expect(props.onConfirmPurchase).not.toHaveBeenCalled();
    expect(props.onSaveReviewedQuantity).not.toHaveBeenCalled();

    const secondDeposit = { ...draft.lines[3]!, id: "another-deposit", sequence: 6,
      sourceRegion: { ...draft.lines[3]!.sourceRegion!, price: { ...draft.lines[3]!.sourceRegion!.price!, y: 0.8 } } };
    const multiple = { ...draft, reviewRevision: 3, printedTotal: eur(1194), lines: [...draft.lines, secondDeposit] };
    await act(async () => view.rerender(<ReceiptReviewScreen {...props} draft={multiple} />));
    fireEvent.press(button(compare));
    expect(button(/1,99.*3 items/)).toBeTruthy();
    await act(async () => fireEvent.press(button(/1,99.*2 deposits/)));
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    fireEvent.press(button("Back to prices"));
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(props.onVerifyPrices).toHaveBeenCalledTimes(1);
  } finally { size.mockRestore(); }
});

test("failed receipt shows one photo match at a time and copies only a deliberately chosen name", async () => {
  const size = jest.spyOn(Image, "getSize").mockImplementation(async () => ({ width: 1000, height: 1600 }));
  const rows = ["Milk", "Tea"].map((rawText, i) => {
    const box = { page: 0, x: 0.1, y: 0.2 + i * 0.2, width: 0.3, height: 0.04 };
    return { rawText, sequence: i + 1, unclearPrice: i === 1,
      weightRegion: i === 1 ? { ...box, y: box.y + 0.05, width: 0.5 } : undefined, sourceRegion: { ...box, price: { ...box, x: 0.7, width: 0.1 } } };
  });
  const session = receiptSessionForRender();
  const props = {
    session, sourceAvailable: true, busy: false, databaseReady: true, message: null, error: null,
    onSubmitManual: jest.fn(), onRetryManual: jest.fn(), onAnalyze: jest.fn(), onTakePhoto: jest.fn(),
    onChooseImage: jest.fn(), onRestoreSource: jest.fn(), onBack: jest.fn(), onPreviewLocalOcr: jest.fn(),
    onCheckManualRecovery: jest.fn(async () => ({ purchaseDay: "2025-01-03", rows, missingTotal: true })),
  };
  const button = (name: string) => screen.getByRole("button", { name });
  const field = (name: string) => screen.getByLabelText(name);
  const layout = () => fireEvent(screen.getByText("Loading receipt image…"), "layout",
    { nativeEvent: { layout: { width: 310 } } });
  const view = render(<ReceiptIntakeScreen {...props} />);
  try {
    await act(async () => fireEvent.press(button("Enter failed receipt manually")));
    expect(screen.getByText(/No verified total. These matches may omit items/)).toBeTruthy();
    for (const key of ["name", "quantity", "paid amount"]) expect(field("Item 1 " + key)).toHaveProp("value", "");
    expect(field("Purchase date and time")).toHaveProp("value", "2025-01-03 ");
    expect(field("Paid total")).toHaveProp("value", "");
    expect(screen.queryByText(/Check the weight × price per kg/)).toBeNull();
    expect(button("Previous receipt match")).toBeDisabled();
    layout();
    expect(screen.queryByText(/Use name/)).toBeNull();
    fireEvent(field("Receipt image for row 1, Milk"), "error");
    expect(screen.queryByText(/Use name/)).toBeNull();
    await act(async () => fireEvent.press(button("Next receipt match")));
    expect(screen.getByText(/Check the weight × price per kg/)).toBeTruthy();
    expect(button("Next receipt match")).toBeDisabled();
    layout();
    expect(screen.queryByText(/Use name/)).toBeNull();
    expect(screen.queryByText("Enlarge price")).toBeNull();
    expect(screen.getByText(/Nearby prices are hard to read/)).toBeTruthy();
    expect(screen.queryByLabelText("Enlarged price for row 2")).toBeNull();
    fireEvent(field("Receipt image for row 2, Tea"), "load");
    expect(field("Enlarged price for row 2").props.source).toEqual({ uri: session.source_uri });
    expect(field("Item 1 paid amount")).toHaveProp("value", "");
    await act(async () => fireEvent.press(button("Previous receipt match")));
    expect(screen.queryByLabelText("Enlarged price for row 2")).toBeNull();
    await act(async () => fireEvent.press(button("Next receipt match")));
    layout();
    fireEvent(field("Receipt image for row 2, Tea"), "load");
    fireEvent.changeText(field("Item 1 name"), "Edited name");
    expect(screen.queryByText(/Use name/)).toBeNull();
    fireEvent.changeText(field("Item 1 name"), "");
    fireEvent.press(button("Use name “Tea”"));
    expect(field("Item 1 name")).toHaveProp("value", "Tea");
    expect(screen.getByText("Unit: piece")).toBeTruthy();
    expect(field("Item 1 quantity")).toHaveProp("value", "");
    expect(field("Item 1 paid amount")).toHaveProp("value", "");
    fireEvent.changeText(field("Store name"), "Market");
    fireEvent.changeText(field("Item 1 paid amount"), "1,89");
    fireEvent.press(button("Review manual purchase"));
    expect(props.onSubmitManual).not.toHaveBeenCalled();
    expect(screen.getByText(/Enter a valid local purchase date/)).toBeTruthy();
    fireEvent.changeText(field("Purchase date and time"), "2025-01-03 14:55");
    fireEvent.press(button("Review manual purchase"));
    expect(props.onSubmitManual).not.toHaveBeenCalled();
    expect(screen.getByText(/positive quantity and paid amount/)).toBeTruthy();
    fireEvent.changeText(field("Item 1 quantity"), "2");
    fireEvent.press(button("Add item"));
    expect(field("Item 2 quantity")).toHaveProp("value", "");
    await act(async () => fireEvent.press(button("Show receipt matches for item 2")));
    expect(screen.queryByLabelText("Receipt image for row 2, Tea")).toBeNull();
    expect(screen.queryByText(/Use name/)).toBeNull();
    fireEvent.press(button("Remove item 2"));
    view.rerender(<ReceiptIntakeScreen {...props} sourceAvailable={false} />);
    expect(screen.queryByText(/receipt matches/)).toBeNull();
    fireEvent.press(button("Review manual purchase"));
    expect(props.onSubmitManual).toHaveBeenCalledTimes(1);
    expect(props.onSubmitManual).toHaveBeenCalledWith({
      storeName: "Market", purchasedAt: new Date("2025-01-03T14:55").toISOString(), printedTotalMinor: null,
      lines: [{ label: "Tea", quantity: { value: 2, unit: "piece" }, paidMinor: 189 }],
    });
    expect(props.onPreviewLocalOcr).not.toHaveBeenCalled();
    expect(props.onAnalyze).not.toHaveBeenCalled();
  } finally { size.mockRestore(); }
});

test("discounted recovery shows both printed rows before copying the name and never fills in money",
  () => checkDiscountRecovery(false));
test("quantity discounts require both images and leave quantity and amounts blank",
  () => checkDiscountRecovery(true));

async function checkDiscountRecovery(checkQuantity: boolean) {
  const size = jest.spyOn(Image, "getSize").mockImplementation(async () => ({ width: 1000, height: 1600 }));
  const strip = (rawText: string, y: number) => {
    const box = { page: 0, x: 0.1, y, width: 0.32, height: 0.035 };
    return { rawText, sequence: 1, sourceRegion: { ...box, price: { ...box, x: 0.7, width: 0.1 } } };
  };
  const label = checkQuantity ? "Mengenvorteil" : "App Preis / Rabatt";
  const rows = [{ ...strip("Pesto", 0.2), unclearPrice: false, checkQuantity, discount: strip(label, 0.26) }];
  const submit = jest.fn();
  try {
    render(<ReceiptIntakeScreen session={receiptSessionForRender()} sourceAvailable busy={false} databaseReady
      message={null} error={null} onAnalyze={jest.fn()} onChooseImage={jest.fn()} onTakePhoto={jest.fn()}
      onSubmitManual={submit} onRetryManual={jest.fn()} onRestoreSource={jest.fn()} onBack={jest.fn()}
      onCheckManualRecovery={async () => ({ rows, missingTotal: checkQuantity })} />);
    await act(async () => fireEvent.press(screen.getByText("Enter failed receipt manually")));
    expect(screen.getByText("Price before discount")).toBeTruthy();
    expect(screen.getByText(checkQuantity ? "Possible quantity discount" : "Item discount")).toBeTruthy();
    if (checkQuantity) {
      expect(screen.getByText(/Check the count × unit price/)).toBeTruthy();
      expect(screen.getByText(/No verified total/)).toBeTruthy();
    }
    for (const label of screen.getAllByText("Loading receipt image…")) {
      fireEvent(label, "layout", { nativeEvent: { layout: { width: 310 } } });
    }
    fireEvent(screen.getByLabelText("Receipt image for row 1, Pesto"), "load");
    expect(screen.queryByText(/Use name/)).toBeNull();
    const discount = screen.getByLabelText("Receipt image for row 1, " + label);
    fireEvent(discount, "load");
    fireEvent.press(screen.getByLabelText("Enlarge discount for row 1"));
    expect(screen.getByLabelText("Enlarged discount for row 1")).toBeTruthy();
    fireEvent.press(screen.getByText("Use name “Pesto”"));
    expect(screen.getByLabelText("Item 1 name")).toHaveProp("value", "Pesto");
    for (const field of ["Item 1 quantity", "Item 1 paid amount", "Paid total"]) {
      expect(screen.getByLabelText(field)).toHaveProp("value", "");
    }
    fireEvent.changeText(screen.getByLabelText("Item 1 name"), "");
    fireEvent(discount, "error");
    expect(screen.queryByText(/Use name/)).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  } finally { size.mockRestore(); }
}

test("basket savings remain separate from item fields and never default a product or total", async () => {
  const size = jest.spyOn(Image, "getSize").mockImplementation(async () => ({ width: 1000, height: 1600 }));
  const strips = ["TOTAL", "TOTAL SAVINGS", "TOTAL TO PAY"].map((rawText, i) => {
    const box = { page: 0, x: 0.1, y: 0.3 + i * 0.12, width: 0.32, height: 0.03 };
    return { rawText, sequence: i + 1, sourceRegion: { ...box, price: { ...box, x: 0.75, width: 0.12 } } };
  });
  const submit = jest.fn();
  try {
    render(<ReceiptIntakeScreen session={receiptSessionForRender()} sourceAvailable busy={false} databaseReady
      message={null} error={null} onAnalyze={jest.fn()} onChooseImage={jest.fn()} onTakePhoto={jest.fn()}
      onSubmitManual={submit} onRetryManual={jest.fn()} onRestoreSource={jest.fn()} onBack={jest.fn()}
      onCheckManualRecovery={async () => ({ rows: [], savings: { kind: "basket", strips } })} />);
    await act(async () => fireEvent.press(screen.getByText("Enter failed receipt manually")));
    expect(screen.getByText("Basket savings")).toBeTruthy();
    expect(screen.queryByText(/Show receipt matches/)).toBeNull();
    await act(async () => fireEvent.press(screen.getByText("Check savings rows")));
    for (const image of screen.getAllByText("Loading receipt image…")) {
      fireEvent(image, "layout", { nativeEvent: { layout: { width: 310 } } });
    }
    for (const strip of strips) {
      fireEvent(screen.getByLabelText(`Receipt image for row ${strip.sequence}, ${strip.rawText}`), "load");
    }
    expect(screen.queryByText(/Use name/)).toBeNull();
    fireEvent.press(screen.getByText("Hide savings rows"));
    for (const field of ["Item 1 name", "Item 1 quantity", "Item 1 paid amount", "Paid total"]) {
      expect(screen.getByLabelText(field)).toHaveProp("value", "");
    }
    expect(submit).not.toHaveBeenCalled();
  } finally { size.mockRestore(); }
});

test("payment comparison works without product matches and leaves manual entry blank", async () => {
  const size = jest.spyOn(Image, "getSize").mockImplementation(async () => ({ width: 1000, height: 1600 }));
  const payment = ["Total CHF", "Visa"].map((rawText, i) => {
    const box = { page: 0, x: 0.1, y: 0.5 + i * 0.12, width: 0.32, height: 0.03 };
    return { rawText, sequence: i + 1, sourceRegion: { ...box, price: { ...box, x: 0.75, width: 0.12 } } };
  });
  const submit = jest.fn();
  try {
    render(<ReceiptIntakeScreen session={receiptSessionForRender()} sourceAvailable busy={false} databaseReady
      message={null} error={null} onAnalyze={jest.fn()} onChooseImage={jest.fn()} onTakePhoto={jest.fn()}
      onSubmitManual={submit} onRetryManual={jest.fn()} onRestoreSource={jest.fn()} onBack={jest.fn()}
      onCheckManualRecovery={async () => ({ rows: [], nonEuroMarker: "CHF", payment })} />);
    await act(async () => fireEvent.press(screen.getByText("Enter failed receipt manually")));
    await act(async () => fireEvent.press(screen.getByText("Compare total and payment")));
    expect(screen.getByText(/receipt may show CHF/)).toBeTruthy();
    for (const image of screen.getAllByText("Loading receipt image…")) {
      fireEvent(image, "layout", { nativeEvent: { layout: { width: 310 } } });
    }
    for (const strip of payment) {
      fireEvent(screen.getByLabelText(`Receipt image for row ${strip.sequence}, ${strip.rawText}`), "load");
    }
    fireEvent.press(screen.getByText("Hide payment rows"));
    for (const field of ["Item 1 name", "Item 1 quantity", "Item 1 paid amount", "Paid total"]) {
      expect(screen.getByLabelText(field)).toHaveProp("value", "");
    }
    expect(submit).not.toHaveBeenCalled();
  } finally { size.mockRestore(); }
});

test("a single total strip does not imply a matching payment or prefill the purchase", async () => {
  const size = jest.spyOn(Image, "getSize").mockImplementation(async () => ({ width: 1000, height: 1600 }));
  const box = { page: 0, x: 0.1, y: 0.6, width: 0.32, height: 0.03 };
  const payment = [{ rawText: "TOTA(A)L", sequence: 1, sourceRegion: { ...box, price: { ...box, x: 0.75, width: 0.12 } } }];
  const submit = jest.fn();
  try {
    render(<ReceiptIntakeScreen session={receiptSessionForRender()} sourceAvailable busy={false} databaseReady
      message={null} error={null} onAnalyze={jest.fn()} onChooseImage={jest.fn()} onTakePhoto={jest.fn()}
      onSubmitManual={submit} onRetryManual={jest.fn()} onRestoreSource={jest.fn()} onBack={jest.fn()}
      onCheckManualRecovery={async () => ({ rows: [], payment })} />);
    await act(async () => fireEvent.press(screen.getByText("Enter failed receipt manually")));
    expect(screen.queryByText("Compare total and payment")).toBeNull();
    await act(async () => fireEvent.press(screen.getByText("Check printed total")));
    fireEvent(screen.getByText("Loading receipt image…"), "layout", { nativeEvent: { layout: { width: 310 } } });
    fireEvent(screen.getByLabelText("Receipt image for row 1, TOTA(A)L"), "load");
    fireEvent.press(screen.getByText("Hide printed total"));
    expect(screen.getByLabelText("Paid total")).toHaveProp("value", "");
    expect(submit).not.toHaveBeenCalled();
  } finally { size.mockRestore(); }
});

test("Kitchen clarifies a printed date only after explicit package review", () => {
  const item = { ...pantryItem(1), printedExpiry: { date: "2020-05-01", source: "manual_entry", observedAt: "2019-01-01T00:00Z" } };
  const props = kitchenProps({ pantry: [item] });
  const view = render(<KitchenScreen {...props} />);
  const button = (name: RegExp) => screen.getByRole("button", { name });
  expect(screen.getByText(/type unknown/)).toBeTruthy();
  fireEvent.press(button(/Review printed label/));
  expect(button(/Save printed expiry/)).toBeDisabled();
  fireEvent.press(button(/Mindestens haltbar bis/));
  fireEvent.press(button(/Cancel label review/));
  expect(props.onSavePrintedExpiry).not.toHaveBeenCalled();
  fireEvent.press(button(/Review printed label/));
  fireEvent.press(button(/Zu verbrauchen bis/));
  fireEvent.press(button(/Save printed expiry/));
  expect(props.onSavePrintedExpiry).toHaveBeenCalledWith(item, "2020-05-01", "use_by");
  view.rerender(<KitchenScreen {...props} pantry={[{ ...item,
    printedExpiry: { ...item.printedExpiry, labelType: "use_by", revision: 1 },
    freshnessAssessment: { assessment: "fresh", assessedAt: new Date().toISOString() },
  }]} />);
  expect(screen.getByText(/Do not eat or cook/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Mark Pantry item 1 to use soon/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Mark Pantry item 1 as fresh/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Mark Pantry item 1 as spoiled/ })).toBeTruthy();
});
