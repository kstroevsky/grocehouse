import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { ScrollView, StyleSheet, TextInput } from "react-native";
import type {
  ExternalProductCandidate,
  MinimumStockRule,
  PantryItem,
  PriceHistoryItem,
  ProductOption,
  RecurringShoppingSuggestion,
  ShoppingIntent,
} from "../../api";
import { RestockScreen, restockEditors } from "../restockScreen";

jest.mock("expo-camera", () => {
  const React = require("react");
  const { View } = require("react-native");
  const permission = { granted: true, status: "granted", canAskAgain: true, expires: "never" };
  return {
    CameraView: (props: object) => React.createElement(View, { ...props, testID: "shopping-barcode-camera" }),
    useCameraPermissions: () => [permission, jest.fn(async () => permission), jest.fn(async () => permission)],
  };
});

const pantry: PantryItem[] = [{
  lotId: "lot-milk",
  productId: "product-milk",
  displayName: "Whole milk",
  remaining: 1,
  acquired: 1,
  unit: "piece",
}];

const products: ProductOption[] = [
  { id: "product-milk", kind: "packaged", displayName: "Whole milk" },
  { id: "product-yogurt", kind: "packaged", displayName: "Yogurt" },
];

const rule: MinimumStockRule = {
  productId: "product-milk",
  productName: "Whole milk",
  minimum: { value: 2, unit: "piece" },
  target: { value: 4, unit: "piece" },
  createdByMemberId: "member-1",
  updatedByMemberId: "member-1",
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
};

const intent: ShoppingIntent = {
  id: "intent-milk",
  productId: "product-milk",
  productName: "Whole milk",
  sourceMovementId: null,
  origin: { kind: "minimum_stock" },
  quantity: { value: 3, unit: "piece" },
  unit: "piece",
  quantityStatus: "exact",
  state: "active",
  resolution: null,
  createdByMemberId: "member-1",
  resolvedByMemberId: null,
  createdAt: "2026-11-29T00:00:00.000Z",
  updatedAt: "2026-11-29T00:00:00.000Z",
  resolvedAt: null,
};

const recurringSuggestion: RecurringShoppingSuggestion = {
  productId: "product-yogurt",
  productName: "Yogurt",
  activeShoppingIntentIds: [],
  evidence: {
    method: "confirmed_purchase_history_v1",
    purchaseLineCount: 3,
    shoppingSessionCount: 3,
    totalShoppingSessionCount: 4,
    support: 0.75,
    purchases: [],
    intervalDays: [7, 8],
    typicalIntervalDays: 7.5,
    lastPurchasedAt: "2026-11-22T12:00:00.000Z",
    nextExpectedAt: "2026-11-30T00:00:00.000Z",
    asOf: "2026-11-29T12:00:00.000Z",
    daysSinceLastPurchase: 7,
    elapsedToTypicalIntervalRatio: 0.933333,
    timingStatus: "upcoming",
    coPurchases: [],
  },
};

function priceHistoryItem(overrides: Partial<PriceHistoryItem> = {}): PriceHistoryItem {
  return {
    id: "price-yogurt-new",
    purchaseLineId: "purchase-line-yogurt-new",
    productId: "product-yogurt",
    displayName: "Yogurt",
    rawText: "Bio Joghurt",
    storeName: "REWE",
    observedAt: "2026-11-30T12:00:00.000Z",
    paidMinor: 249,
    currency: "EUR",
    basis: { kind: "package", paid: { minor: 249, currency: "EUR" }, packages: 1 },
    ...overrides,
  };
}

function baseProps() {
  return {
    pantry,
    currentMemberId: "member-1",
    products,
    prices: [] as PriceHistoryItem[],
    rules: [rule],
    intents: [intent],
    recurringSuggestions: [recurringSuggestion],
    busy: false,
    message: null,
    error: null,
    onAddProduct: jest.fn(),
    onCreateProduct: jest.fn(),
    onCreateAndAddProduct: jest.fn(),
    onFindBarcode: jest.fn(),
    onFindAndAddBarcode: jest.fn(),
    onSearchExternalProducts: jest.fn(async (_query: string): Promise<ExternalProductCandidate[]> => []),
    onResolve: jest.fn(),
    onEdit: jest.fn(),
    onSave: jest.fn(),
    onRemove: jest.fn(),
    onRefresh: jest.fn(),
    onLoadResolved: jest.fn(async (): Promise<ShoppingIntent[]> => []),
    onRetryQueuedChanges: jest.fn(),
    onBack: jest.fn(),
  };
}

test("Shopping lets members review recent resolutions without altering active items or purchases", async () => {
  const props = baseProps();
  const resolved = (id: string, productName: string, resolution: ShoppingIntent["resolution"], date: string): ShoppingIntent => ({
    ...intent,
    id,
    productName,
    state: "resolved",
    resolution,
    resolvedAt: date,
    resolvedByMemberId: id === "r1" ? "member-1" : "member-2",
  });
  props.onLoadResolved.mockResolvedValue([
    intent,
    resolved("r1", "Yogurt", "completed", "2026-12-10T09:00:00.000Z"),
    resolved("r2", "Flour", "dismissed", "2026-12-12T09:00:00.000Z"),
    resolved("r3", "Apples", "no_longer_needed", "2026-12-11T09:00:00.000Z"),
    resolved("r4", "Oats", "completed", "2026-12-09T09:00:00.000Z"),
    resolved("r5", "Rice", "completed", "2026-12-08T09:00:00.000Z"),
    resolved("r6", "Beans", "completed", "2026-12-07T09:00:00.000Z"),
  ]);
  render(<RestockScreen {...props} />);

  expect(props.onLoadResolved).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Show recently resolved Shopping" }));
  await screen.findByText("Flour");
  expect(props.onLoadResolved).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Shopping list decisions only. Marking bought does not record a purchase or change pantry stock.")).toBeTruthy();
  expect(screen.getByText("Dismissed · 2026-12-12 · by another household member")).toBeTruthy();
  expect(screen.getByText("No longer needed · 2026-12-11 · by another household member")).toBeTruthy();
  expect(screen.getByText("Marked bought · 2026-12-10 · by you")).toBeTruthy();
  expect(screen.queryByText("Beans")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Show more resolved Shopping items" }));
  expect(screen.getByText("Beans")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onRefresh).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Hide recently resolved Shopping" }));
  expect(screen.queryByText("Flour")).toBeNull();
});

test("Shopping resolution history reports read failures and retries without losing active list", async () => {
  const props = baseProps();
  props.onLoadResolved.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce([]);
  render(<RestockScreen {...props} />);

  fireEvent.press(screen.getByRole("button", { name: "Show recently resolved Shopping" }));
  await screen.findByText("Could not load recently resolved Shopping items. Retry to check the latest history.");
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Refresh resolved Shopping history" }));
  await screen.findByText("No resolved Shopping items yet.");
  expect(props.onLoadResolved).toHaveBeenCalledTimes(2);
  expect(props.onResolve).not.toHaveBeenCalled();
});

test("Shopping ignores resolved-history reads finishing after the history is closed and reopened", async () => {
  const props = baseProps();
  let finishOldRead!: (intents: ShoppingIntent[]) => void;
  props.onLoadResolved
    .mockImplementationOnce(() => new Promise<ShoppingIntent[]>((resolve) => { finishOldRead = resolve; }))
    .mockResolvedValueOnce([]);
  render(<RestockScreen {...props} />);

  fireEvent.press(screen.getByRole("button", { name: "Show recently resolved Shopping" }));
  expect(screen.getByText("Loading resolved Shopping items…")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Hide recently resolved Shopping" }));
  fireEvent.press(screen.getByRole("button", { name: "Show recently resolved Shopping" }));
  await screen.findByText("No resolved Shopping items yet.");
  await act(async () => {
    finishOldRead([{ ...intent, id: "old", state: "resolved", resolution: "completed", productName: "Stale Milk" }]);
  });
  expect(screen.queryByText("Stale Milk")).toBeNull();
  expect(screen.getByText("No resolved Shopping items yet.")).toBeTruthy();
  expect(props.onLoadResolved).toHaveBeenCalledTimes(2);
});

test("Shopping filters resolved history by product name and resolution without changing requests", async () => {
  const props = baseProps();
  const resolved = (id: string, name: string, resolution: Exclude<ShoppingIntent["resolution"], null>): ShoppingIntent => ({
    ...intent,
    id,
    productName: name,
    state: "resolved",
    resolution,
    resolvedAt: `2026-12-${String(12 - Number(id.slice(1))).padStart(2, "0")}T09:00:00.000Z`,
  });
  props.onLoadResolved.mockResolvedValue([
    resolved("r1", "Yogurt Greek", "completed"),
    resolved("r2", "Yogurt plain", "dismissed"),
    resolved("r3", "Flour", "completed"),
    resolved("r4", "Rice", "no_longer_needed"),
    resolved("r5", "Beans", "dismissed"),
    resolved("r6", "Apples", "completed"),
    resolved("r7", "Oats", "completed"),
  ]);
  render(<RestockScreen {...props} />);

  fireEvent.press(screen.getByRole("button", { name: "Show recently resolved Shopping" }));
  await screen.findByText("Showing 5 of 7 matching resolved items");
  expect(screen.queryByText("Oats")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Show more resolved Shopping items" }));
  expect(screen.getByText("Showing 7 of 7 matching resolved items")).toBeTruthy();

  fireEvent.changeText(screen.getByLabelText("Search resolved Shopping history"), " YOGURT ");
  expect(screen.getByText("Showing 2 of 2 matching resolved items")).toBeTruthy();
  expect(screen.getByText("Yogurt Greek")).toBeTruthy();
  expect(screen.getByText("Yogurt plain")).toBeTruthy();
  expect(screen.queryByText("Flour")).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Filter resolved Shopping: All statuses" }));
  expect(screen.getByRole("button", { name: "Filter resolved Shopping: All statuses" }).props.accessibilityState.selected).toBe(true);
  fireEvent.press(screen.getByRole("button", { name: "Filter resolved Shopping: Marked bought" }));
  expect(screen.getByRole("button", { name: "Filter resolved Shopping: Marked bought" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Filter resolved Shopping: Marked bought" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getByText("Showing 1 of 1 matching resolved items")).toBeTruthy();
  expect(screen.queryByText("Yogurt plain")).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Filter resolved Shopping: No longer needed" }));
  expect(screen.getByText("No resolved Shopping items match these filters.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Filter resolved Shopping: Dismissed" }));
  expect(screen.getByText("Yogurt plain")).toBeTruthy();
  expect(screen.queryByText("Yogurt Greek")).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Hide recently resolved Shopping" }));
  fireEvent.press(screen.getByRole("button", { name: "Show recently resolved Shopping" }));
  await screen.findByText("Showing 1 of 1 matching resolved items");
  expect(screen.getByRole("button", { name: "Filter resolved Shopping: Dismissed" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getByLabelText("Search resolved Shopping history").props.value).toBe(" YOGURT ");

  fireEvent.press(screen.getByRole("button", { name: "Clear resolved Shopping filters" }));
  expect(screen.getByText("Showing 5 of 7 matching resolved items")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Filter resolved Shopping: All statuses" })).toBeTruthy();
  expect(screen.getByLabelText("Search resolved Shopping history").props.value).toBe("");
  expect(props.onAddProduct).not.toHaveBeenCalled();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onLoadResolved).toHaveBeenCalledTimes(2);
});

test("Shopping repeats an exact resolved request through the explicit add path only once while pending", async () => {
  const props = baseProps();
  const resolvedYogurt: ShoppingIntent = {
    ...intent,
    id: "resolved-yogurt",
    productId: "product-yogurt",
    productName: "Yogurt",
    origin: { kind: "recipe", recipeId: "recipe-1" },
    quantity: { value: 750, unit: "g" },
    quantityStatus: "exact",
    state: "resolved",
    resolution: "completed",
    resolvedAt: "2026-12-11T09:00:00.000Z",
    resolvedByMemberId: "member-1",
  };
  props.onLoadResolved.mockResolvedValue([resolvedYogurt]);
  let finishAdd!: () => void;
  props.onAddProduct.mockImplementation(() => new Promise<void>((resolve) => { finishAdd = resolve; }));
  const view = render(<RestockScreen {...props} />);

  fireEvent.press(screen.getByRole("button", { name: "Show recently resolved Shopping" }));
  await screen.findByText("Yogurt");
  const repeat = screen.getByRole("button", { name: "Add Yogurt to Shopping again" });
  fireEvent.press(repeat);
  fireEvent.press(repeat);
  expect(props.onAddProduct).toHaveBeenCalledTimes(1);
  expect(props.onAddProduct).toHaveBeenCalledWith("product-yogurt", { value: 750, unit: "g" });
  expect(screen.getByText("Marked bought · 2026-12-11 · by you")).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onRefresh).not.toHaveBeenCalled();

  await act(async () => { finishAdd(); });
  view.rerender(<RestockScreen {...props} intents={[intent, {
    ...resolvedYogurt,
    id: "new-explicit-yogurt",
    origin: { kind: "explicit_user" },
    state: "active",
    resolution: null,
    resolvedAt: null,
  }]} />);
  expect(screen.getByRole("button", { name: "Yogurt already on Shopping" }).props.accessibilityState?.disabled).toBe(true);
  expect(screen.getByText("Marked bought · 2026-12-11 · by you")).toBeTruthy();
});

test("Shopping does not turn uncertain historical quantities into exact new requests", async () => {
  const props = baseProps();
  props.onLoadResolved.mockResolvedValue([
    {
      ...intent,
      id: "resolved-estimate",
      productId: "product-yogurt",
      productName: "Yogurt",
      quantityStatus: "estimated",
      quantity: { value: 2, unit: "piece" },
      origin: { kind: "depletion_event", movementId: "movement-1" },
      state: "resolved",
      resolution: "dismissed",
    },
    {
      ...intent,
      id: "resolved-incomplete",
      quantityStatus: "incomplete",
      quantity: null,
      origin: { kind: "explicit_user", note: "Old note" },
      state: "resolved",
      resolution: "no_longer_needed",
    },
  ]);
  render(<RestockScreen {...props} />);

  fireEvent.press(screen.getByRole("button", { name: "Show recently resolved Shopping" }));
  await screen.findByText("Yogurt");
  expect(screen.getAllByText("Historical quantity was uncertain. A new request will need its quantity set.")).toHaveLength(2);
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt to Shopping again" }));
  await waitFor(() => expect(props.onAddProduct).toHaveBeenCalledTimes(1));
  expect(props.onAddProduct).toHaveBeenLastCalledWith("product-yogurt", undefined);
  await act(async () => { await Promise.resolve(); });
  // An active minimum-stock request must not block a separate deliberate explicit request.
  fireEvent.press(screen.getByRole("button", { name: "Add Whole milk to Shopping again" }));
  await waitFor(() => expect(props.onAddProduct).toHaveBeenCalledTimes(2));
  expect(props.onAddProduct).toHaveBeenLastCalledWith("product-milk", undefined);
});

test("Shopping allows a failed repeat request to be retried without changing history", async () => {
  const props = baseProps();
  props.onLoadResolved.mockResolvedValue([{
    ...intent,
    id: "resolved-yogurt",
    productId: "product-yogurt",
    productName: "Yogurt",
    origin: { kind: "explicit_user" },
    state: "resolved",
    resolution: "dismissed",
    resolvedByMemberId: "member-1",
  }]);
  props.onAddProduct.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(undefined);
  render(<RestockScreen {...props} />);

  fireEvent.press(screen.getByRole("button", { name: "Show recently resolved Shopping" }));
  await screen.findByText("Yogurt");
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt to Shopping again" }));
  await screen.findByText("Could not add Yogurt again. Retry when Shopping is available.");
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt to Shopping again" }));
  await waitFor(() => expect(props.onAddProduct).toHaveBeenCalledTimes(2));
  expect(screen.getByText("Dismissed · Date unavailable · by you")).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
});

test("Shopping explicitly searches Open Food Facts and imports a selected result with item details", async () => {
  const props = baseProps();
  props.onSearchExternalProducts.mockResolvedValue([
    { barcode: "8711327624511", displayName: "Green ice tea strawberry", brand: "Lipton", quantityText: "1,5 l" },
  ]);
  render(<RestockScreen {...props} />);

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "Lipton strawberry");
  expect(props.onSearchExternalProducts).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts by name" }));
  await screen.findByText("Green ice tea strawberry");
  expect(props.onSearchExternalProducts).toHaveBeenCalledWith("Lipton strawberry");
  expect(screen.getByText("Lipton · 1,5 l")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "2,5");
  fireEvent.press(screen.getByRole("button", { name: "Shopping quantity unit l" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "Bring cold");
  fireEvent.press(screen.getByRole("button", { name: "Import and add Green ice tea strawberry (8711327624511)" }));
  expect(props.onFindAndAddBarcode).toHaveBeenCalledWith("8711327624511", { value: 2.5, unit: "l" }, "Bring cold");
  fireEvent.press(screen.getByRole("button", { name: "Import Green ice tea strawberry (8711327624511) to household" }));
  expect(props.onFindBarcode).toHaveBeenCalledWith("8711327624511");
}, 20000);

test("Shopping adds known external matches directly from the household catalog", async () => {
  const props = baseProps();
  props.products = [
    { ...products[0], barcode: "4006381333931" },
    { ...products[1], barcode: "8711327624511" },
  ];
  props.onSearchExternalProducts.mockResolvedValue([
    { barcode: "4006381333931", displayName: "Market milk" },
    { barcode: "8711327624511", displayName: "Market yogurt" },
  ]);
  render(<RestockScreen {...props} />);

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "Market");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts by name" }));
  await screen.findByText("Market yogurt");

  expect(screen.getByText("In household catalog · Yogurt")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Market milk already on shopping list" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /Import Market yogurt/ })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "3");
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "Natural please");
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt from household catalog" }));

  expect(props.onAddProduct).toHaveBeenCalledWith("product-yogurt", { value: 3, unit: "piece" }, "Natural please");
  expect(props.onFindAndAddBarcode).not.toHaveBeenCalled();
  expect(props.onFindBarcode).not.toHaveBeenCalled();
}, 20000);

test("Shopping discards stale external searches and surfaces empty and failed queries", async () => {
  const props = baseProps();
  let resolveFirst!: (products: Array<{ barcode: string; displayName: string }>) => void;
  const firstSearch = new Promise<Array<{ barcode: string; displayName: string }>>((resolve) => {
    resolveFirst = resolve;
  });
  props.onSearchExternalProducts.mockImplementation(async (query: string) => {
    if (query === "First product") return firstSearch;
    if (query === "Error product") throw new Error("Provider unavailable");
    return [];
  });
  render(<RestockScreen {...props} />);
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "First product");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts by name" }));
  expect(screen.getByText("Searching Open Food Facts…")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "Second product");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts by name" }));
  await screen.findByText("No Open Food Facts products found. Try another name.");
  resolveFirst([{ barcode: "8711327624511", displayName: "Stale product" }]);
  await waitFor(() => expect(screen.queryByText("Stale product")).toBeNull());

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "Error product");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts by name" }));
  await screen.findByText("Provider unavailable");
  expect(screen.queryByText("No Open Food Facts products found. Try another name.")).toBeNull();
});

test("Shopping reveals external matches in batches while keeping household matches available", async () => {
  const props = baseProps();
  props.onSearchExternalProducts.mockResolvedValue(Array.from({ length: 20 }, (_, index) => ({
    barcode: String(4006381333931 + index),
    displayName: `External milk ${index + 1}`,
  })));
  render(<RestockScreen {...props} />);
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "Whole milk");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts by name" }));
  await screen.findByText("Open Food Facts matches");

  expect(screen.getByRole("button", { name: "Whole milk already on shopping list" })).toBeTruthy();
  expect(screen.getByText("Showing 8 of 20 Open Food Facts matches")).toBeTruthy();
  expect(screen.queryByText("External milk 9")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Show more Open Food Facts matches" }));
  expect(screen.getByText("External milk 16")).toBeTruthy();
  expect(screen.queryByText("External milk 17")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Show more Open Food Facts matches" }));
  expect(screen.getByText("Showing 20 of 20 Open Food Facts matches")).toBeTruthy();
  expect(screen.getByText("External milk 20")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show more Open Food Facts matches" })).toBeNull();

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "Other product");
  expect(screen.queryByText("Open Food Facts matches")).toBeNull();
  expect(screen.queryByText("External milk 20")).toBeNull();
});

test("Shopping shows recorded quantities by exact product and unit with freshness cautions", () => {
  const props = baseProps();
  props.pantry = [
    ...pantry,
    { ...pantry[0]!, lotId: "milk-second", remaining: 2 },
    { ...pantry[0]!, lotId: "milk-mass", remaining: 500, unit: "g",
      freshnessAssessment: { assessment: "spoiled", assessedAt: "2026-11-29T12:00:00.000Z" },
      effectiveExpiry: { date: "2000-01-01", basis: ["printed_expiry"] } },
    { ...pantry[0]!, lotId: "milk-volume", remaining: 750, unit: "ml",
      effectiveExpiry: { date: "2000-01-01", basis: ["printed_expiry"] } },
    { ...pantry[0]!, lotId: "milk-empty", remaining: 0,
      freshnessAssessment: { assessment: "spoiled", assessedAt: "2026-11-29T12:00:00.000Z" } },
    { ...pantry[0]!, lotId: "milk-invalid", remaining: Number.POSITIVE_INFINITY },
    { ...pantry[0]!, lotId: "other-stock", productId: "product-yogurt", remaining: 40 },
  ];
  render(<RestockScreen {...props} />);

  expect(screen.getByText("Recorded in pantry · 3×, 500 g, 750 ml")).toBeTruthy();
  expect(screen.getByText("Check freshness · 1 lot marked spoiled · 1 lot past effective expiry")).toBeTruthy();
  expect(screen.getByText("Need 3×")).toBeTruthy();
  expect(props.onAddProduct).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(props.onResolve).not.toHaveBeenCalled();
});

test("Shopping pantry balances update from refreshed stock and never match by display name", () => {
  const props = baseProps();
  props.pantry = [{ ...pantry[0]!, lotId: "same-name-other", productId: "different-product", remaining: 99 }];
  const view = render(<RestockScreen {...props} />);
  expect(screen.queryByText(/Recorded in pantry/)).toBeNull();

  view.rerender(<RestockScreen {...props} pantry={[{ ...pantry[0]!, remaining: 0.125, unit: "g" }]} />);
  expect(screen.getByText("Recorded in pantry · 0.125 g")).toBeTruthy();
  expect(screen.queryByText(/Check freshness/)).toBeNull();

  view.rerender(<RestockScreen {...props} pantry={[]} />);
  expect(screen.queryByText(/Recorded in pantry/)).toBeNull();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping offers confirmed co-purchases of active items with a durable add action", () => {
  const props = baseProps();
  props.products = [...products, { id: "product-eggs", kind: "packaged", displayName: "Eggs" }];
  props.recurringSuggestions = [{
    ...recurringSuggestion,
    productId: "product-milk",
    productName: "Whole milk",
    evidence: {
      ...recurringSuggestion.evidence,
      shoppingSessionCount: 4,
      coPurchases: [
        { productId: "product-eggs", productName: "Eggs", pairSessionCount: 3, support: 0.6, confidence: 0.75, lift: 1.2, sourcePurchaseIds: ["p1", "p2", "p3"] },
        { productId: "product-yogurt", productName: "Yogurt", pairSessionCount: 1, support: 0.2, confidence: 0.25, lift: 1, sourcePurchaseIds: ["p1"] },
        { productId: "product-archived", productName: "Archived", pairSessionCount: 3, support: 0.6, confidence: 0.75, lift: 1.2, sourcePurchaseIds: ["p1", "p2", "p3"] },
      ],
    },
  }];
  const view = render(<RestockScreen {...props} />);

  expect(screen.getByText("Frequently bought together")).toBeTruthy();
  expect(screen.getByText("Bought with Whole milk in 3 of 4 confirmed shopping sessions")).toBeTruthy();
  fireEvent.press(screen.getByLabelText("Hide shopping suggestions"));
  expect(screen.queryByText("Frequently bought together")).toBeNull();
  expect(screen.queryByLabelText("Add Eggs from purchase history")).toBeNull();
  fireEvent.press(screen.getByLabelText("Show all shopping suggestions"));
  expect(props.onAddProduct).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Add Yogurt from purchase history" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add Archived from purchase history" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "2,5");
  fireEvent.press(screen.getByRole("button", { name: "Shopping quantity unit kg" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "For the weekend");
  fireEvent.press(screen.getByRole("button", { name: "Add Eggs from purchase history" }));
  expect(props.onAddProduct).toHaveBeenCalledWith("product-eggs", { value: 2.5, unit: "kg" }, "For the weekend");

  view.rerender(<RestockScreen {...props} busy />);
  expect(screen.getByRole("button", { name: "Add Eggs from purchase history" })).toBeDisabled();
  view.rerender(<RestockScreen {...props} intents={[]} />);
  expect(screen.queryByText("Frequently bought together")).toBeNull();
});

test("Shopping deduplicates co-purchase suggestions across active items and reveals more progressively", () => {
  const props = baseProps();
  const extraProducts: ProductOption[] = Array.from({ length: 5 }, (_, index) => ({
    id: `product-extra-${index}`,
    kind: "packaged",
    displayName: `Extra ${index}`,
  }));
  props.products = [...products, ...extraProducts];
  props.intents = [{ ...intent }, { ...intent, id: "intent-yogurt", productId: "product-yogurt", productName: "Yogurt" }];
  const pairs = extraProducts.map((product) => ({
    productId: product.id,
    productName: product.displayName,
    pairSessionCount: 2,
    support: 0.5,
    confidence: 0.5,
    lift: 1,
    sourcePurchaseIds: ["p1", "p2"],
  }));
  props.recurringSuggestions = [
    { ...recurringSuggestion, productId: "product-milk", productName: "Whole milk", evidence: { ...recurringSuggestion.evidence, shoppingSessionCount: 4, coPurchases: [
      ...pairs,
      { productId: "product-yogurt", productName: "Yogurt", pairSessionCount: 3, support: 0.6, confidence: 0.75, lift: 1, sourcePurchaseIds: ["p1", "p2", "p3"] },
    ] } },
    { ...recurringSuggestion, productId: "product-yogurt", productName: "Yogurt", evidence: { ...recurringSuggestion.evidence, shoppingSessionCount: 3, coPurchases: [
      { ...pairs[0]!, pairSessionCount: 3, confidence: 1, sourcePurchaseIds: ["p1", "p2", "p3"] },
    ] } },
  ];
  render(<RestockScreen {...props} />);

  expect(screen.getAllByRole("button", { name: "Add Extra 0 from purchase history" })).toHaveLength(1);
  expect(screen.getByText("Bought with Yogurt in 3 of 3 confirmed shopping sessions")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add Yogurt from purchase history" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add Extra 4 from purchase history" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Show more frequently bought together" }));
  expect(screen.getByRole("button", { name: "Add Extra 4 from purchase history" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show more frequently bought together" })).toBeNull();
});

test("Shopping shows the latest available purchase per product and adds it without duplicating active intents", () => {
  const props = baseProps();
  props.products = [
    ...products,
    { id: "product-eggs", kind: "packaged", displayName: "Eggs" },
    { id: "ocr:line-1", kind: "generic", displayName: "Unresolved receipt item" },
  ];
  props.prices = [
    priceHistoryItem({
      id: "price-yogurt-old",
      purchaseLineId: "purchase-line-yogurt-old",
      observedAt: "2026-11-20T12:00:00.000Z",
      paidMinor: 199,
      basis: { kind: "package", paid: { minor: 199, currency: "EUR" }, packages: 1 },
    }),
    priceHistoryItem(),
    priceHistoryItem({
      id: "price-eggs",
      purchaseLineId: "purchase-line-eggs",
      productId: "product-eggs",
      displayName: "Eggs",
      rawText: "Eier 10er",
      storeName: "Edeka",
      observedAt: "2026-11-28T12:00:00.000Z",
      paidMinor: 179,
      basis: { kind: "piece", paid: { minor: 179, currency: "EUR" }, pieces: 10 },
    }),
    priceHistoryItem({
      id: "price-milk",
      purchaseLineId: "purchase-line-milk",
      productId: "product-milk",
      displayName: "Whole milk",
      rawText: "Vollmilch 3,5%",
      storeName: "Aldi",
      observedAt: "2026-11-18T12:00:00.000Z",
      paidMinor: 129,
    }),
    priceHistoryItem({
      id: "price-unresolved",
      purchaseLineId: "purchase-line-unresolved",
      productId: "ocr:line-1",
      displayName: "Unresolved receipt item",
    }),
    priceHistoryItem({
      id: "price-missing",
      purchaseLineId: "purchase-line-missing",
      productId: "product-missing",
      displayName: "Missing product",
    }),
  ];
  const view = render(<RestockScreen {...props} />);

  const recentPurchaseButtons = screen.getAllByRole("button", { name: /from recent purchase/ });
  expect(recentPurchaseButtons).toHaveLength(2);
  expect(recentPurchaseButtons[0]).toHaveTextContent("Add Yogurt from recent purchase");
  expect(recentPurchaseButtons[1]).toHaveTextContent("Add Eggs from recent purchase");
  expect(screen.getByText(/REWE · Bio Joghurt · 2026-11-30/)).toBeTruthy();
  expect(screen.getByText(/Paid · 2,49.*1 package/)).toBeTruthy();
  expect(screen.getByText(/Previous comparable at REWE · 1,99.*2026-11-20.*\+0,50/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Whole milk already on shopping list" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /Unresolved receipt item/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Missing product/ })).toBeNull();

  fireEvent.press(recentPurchaseButtons[1]!);
  expect(props.onAddProduct).toHaveBeenCalledWith("product-eggs", undefined, undefined);

  view.rerender(<RestockScreen {...props} busy />);
  expect(screen.getByRole("button", { name: "Add Yogurt from recent purchase" })).toBeDisabled();
});

const repeatablePurchases: Array<{
  name: string;
  basis: PriceHistoryItem["basis"];
  quantity: { value: number; unit: "piece" | "g" | "kg" | "ml" | "l" };
  label: string;
}> = [
  { name: "pieces", basis: { kind: "piece", paid: { minor: 249, currency: "EUR" }, pieces: 10 }, quantity: { value: 10, unit: "piece" }, label: "10×" },
  { name: "grams", basis: { kind: "mass", paid: { minor: 249, currency: "EUR" }, quantity: { value: 750, unit: "g" } }, quantity: { value: 750, unit: "g" }, label: "750 g" },
  { name: "kilograms", basis: { kind: "mass", paid: { minor: 249, currency: "EUR" }, quantity: { value: 1.5, unit: "kg" } }, quantity: { value: 1.5, unit: "kg" }, label: "1.5 kg" },
  { name: "milliliters", basis: { kind: "volume", paid: { minor: 249, currency: "EUR" }, quantity: { value: 500, unit: "ml" } }, quantity: { value: 500, unit: "ml" }, label: "500 ml" },
  { name: "liters", basis: { kind: "volume", paid: { minor: 249, currency: "EUR" }, quantity: { value: 0.75, unit: "l" } }, quantity: { value: 0.75, unit: "l" }, label: "0.75 l" },
];

test.each(repeatablePurchases)("Recent purchases repeat verified $name without using entered quantities", ({ basis, quantity: expectedQuantity, label }) => {
  const props = baseProps();
  props.prices = [priceHistoryItem({ basis })];
  render(<RestockScreen {...props} />);

  const buttonName = `Add Yogurt · repeat ${label}`;
  expect(screen.getByRole("button", { name: buttonName })).toBeEnabled();
  expect(props.onAddProduct).not.toHaveBeenCalled();

  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "0");
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "  Choose freshest  ");
  expect(screen.getByRole("button", { name: "Add Yogurt from recent purchase" })).toBeDisabled();
  expect(screen.getByRole("button", { name: buttonName })).toBeEnabled();

  fireEvent.press(screen.getByRole("button", { name: buttonName }));
  expect(props.onAddProduct).toHaveBeenCalledTimes(1);
  expect(props.onAddProduct).toHaveBeenCalledWith("product-yogurt", expectedQuantity, "Choose freshest");
});

const invalidRepeatPurchases: Array<{ name: string; price: PriceHistoryItem }> = [
    { name: "package", price: priceHistoryItem() },
    { name: "line", price: priceHistoryItem({ basis: { kind: "line", paid: { minor: 249, currency: "EUR" } } }) },
    { name: "fractional pieces", price: priceHistoryItem({ basis: { kind: "piece", paid: { minor: 249, currency: "EUR" }, pieces: 1.5 } }) },
    { name: "unsafe pieces", price: priceHistoryItem({ basis: { kind: "piece", paid: { minor: 249, currency: "EUR" }, pieces: Number.MAX_SAFE_INTEGER + 1 } }) },
    { name: "negative mass", price: priceHistoryItem({ basis: { kind: "mass", paid: { minor: 249, currency: "EUR" }, quantity: { value: -1, unit: "g" } } }) },
    { name: "zero volume", price: priceHistoryItem({ basis: { kind: "volume", paid: { minor: 249, currency: "EUR" }, quantity: { value: 0, unit: "l" } } }) },
    { name: "nonfinite mass", price: priceHistoryItem({ basis: { kind: "mass", paid: { minor: 249, currency: "EUR" }, quantity: { value: Infinity, unit: "kg" } } }) },
    { name: "unrepresentable precision", price: priceHistoryItem({ basis: { kind: "mass", paid: { minor: 249, currency: "EUR" }, quantity: { value: 1.005, unit: "kg" } } }) },
    { name: "wrong mass unit", price: priceHistoryItem({ basis: { kind: "mass", paid: { minor: 249, currency: "EUR" }, quantity: { value: 1, unit: "l" } } }) },
    { name: "wrong volume unit", price: priceHistoryItem({ basis: { kind: "volume", paid: { minor: 249, currency: "EUR" }, quantity: { value: 1, unit: "g" } } }) },
    { name: "mismatched paid amount", price: priceHistoryItem({ basis: { kind: "piece", paid: { minor: 248, currency: "EUR" }, pieces: 2 } }) },
    { name: "mismatched currency", price: priceHistoryItem({ basis: { kind: "piece", paid: { minor: 249, currency: "USD" as "EUR" }, pieces: 2 } }) },
    { name: "missing receipt line", price: priceHistoryItem({ purchaseLineId: "", basis: { kind: "piece", paid: { minor: 249, currency: "EUR" }, pieces: 2 } }) },
    { name: "missing store", price: priceHistoryItem({ storeName: "", basis: { kind: "piece", paid: { minor: 249, currency: "EUR" }, pieces: 2 } }) },
    { name: "invalid purchase date", price: priceHistoryItem({ observedAt: "unknown", basis: { kind: "piece", paid: { minor: 249, currency: "EUR" }, pieces: 2 } }) },
];

test.each(invalidRepeatPurchases)("Recent purchases hide repeat actions for $name", ({ price }) => {
  const props = baseProps();
  props.prices = [price];
  render(<RestockScreen {...props} />);
  expect(screen.queryByRole("button", { name: /Add Yogurt · repeat/ })).toBeNull();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Recent purchases use the newest valid quantity for the same product and identify older evidence", () => {
  const props = baseProps();
  props.prices = [
    priceHistoryItem({
      id: "bad-newer",
      observedAt: "2026-12-01T12:00:00.000Z",
      basis: { kind: "piece", paid: { minor: 999, currency: "EUR" }, pieces: 5 },
    }),
    priceHistoryItem({
      id: "good-older",
      observedAt: "2026-11-25T12:00:00.000Z",
      paidMinor: 249,
      basis: { kind: "piece", paid: { minor: 249, currency: "EUR" }, pieces: 4 },
    }),
    priceHistoryItem({
      id: "unrelated-milk",
      productId: "product-milk",
      observedAt: "2026-11-24T12:00:00.000Z",
      basis: { kind: "piece", paid: { minor: 249, currency: "EUR" }, pieces: 12 },
    }),
  ];
  render(<RestockScreen {...props} />);

  const repeat = screen.getByRole("button", { name: "Add Yogurt · repeat 4× from 2026-11-25" });
  expect(props.onAddProduct).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: /Add Whole milk · repeat/ })).toBeNull();
  fireEvent.press(repeat);
  expect(props.onAddProduct).toHaveBeenCalledWith("product-yogurt", { value: 4, unit: "piece" }, undefined);
});

test("Recent purchase repeat quantity respects busy state and note limits", () => {
  const props = baseProps();
  props.prices = [priceHistoryItem({ basis: { kind: "piece", paid: { minor: 249, currency: "EUR" }, pieces: 2 } })];
  const view = render(<RestockScreen {...props} />);
  const label = "Add Yogurt · repeat 2×";
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "x".repeat(1001));
  expect(screen.getByRole("button", { name: label })).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "");
  view.rerender(<RestockScreen {...props} busy />);
  expect(screen.getByRole("button", { name: label })).toBeDisabled();
  view.rerender(<RestockScreen {...props} intents={[...props.intents, { ...intent, id: "intent-yogurt", productId: "product-yogurt" }]} busy={false} />);
  expect(screen.queryByRole("button", { name: label })).toBeNull();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping compares only distinct older purchases with the same store, receipt text and exact price basis", () => {
  const props = baseProps();
  props.prices = [
    priceHistoryItem(),
    priceHistoryItem({
      id: "same-line",
      paidMinor: 209,
      basis: { kind: "package", paid: { minor: 209, currency: "EUR" }, packages: 1 },
      observedAt: "2026-11-29T12:00:00.000Z",
    }),
    priceHistoryItem({
      id: "different-store",
      purchaseLineId: "purchase-line-other-store",
      storeName: "Edeka",
      paidMinor: 199,
      basis: { kind: "package", paid: { minor: 199, currency: "EUR" }, packages: 1 },
      observedAt: "2026-11-28T12:00:00.000Z",
    }),
    priceHistoryItem({
      id: "different-quantity",
      purchaseLineId: "purchase-line-two-packages",
      basis: { kind: "package", paid: { minor: 329, currency: "EUR" }, packages: 2 },
      paidMinor: 329,
      observedAt: "2026-11-27T12:00:00.000Z",
    }),
    priceHistoryItem({
      id: "different-receipt-description",
      purchaseLineId: "purchase-line-other-package",
      rawText: "Bio Joghurt Großpackung",
      paidMinor: 199,
      basis: { kind: "package", paid: { minor: 199, currency: "EUR" }, packages: 1 },
      observedAt: "2026-11-26T12:00:00.000Z",
    }),
  ];
  render(<RestockScreen {...props} />);

  expect(screen.getByText(/Paid · 2,49/)).toBeTruthy();
  expect(screen.queryByText(/Previous comparable/)).toBeNull();
});

test("Shopping excludes receipt-line prices from comparisons without a verified quantity basis", () => {
  const props = baseProps();
  const basis = { kind: "line" as const, paid: { minor: 249, currency: "EUR" as const } };
  props.prices = [
    priceHistoryItem({ basis }),
    priceHistoryItem({
      id: "older-receipt-line",
      purchaseLineId: "purchase-line-older",
      observedAt: "2026-11-20T12:00:00.000Z",
      paidMinor: 199,
      basis: { kind: "line", paid: { minor: 199, currency: "EUR" } },
    }),
  ];
  render(<RestockScreen {...props} />);

  expect(screen.getByText(/Paid · 2,49.*receipt line/)).toBeTruthy();
  expect(screen.queryByText(/Previous comparable/)).toBeNull();
});

test("Shopping compares the nearest older mass price in €/kg across g and kg quantities", () => {
  const props = baseProps();
  props.prices = [
    priceHistoryItem({
      id: "latest-mass",
      paidMinor: 360,
      basis: { kind: "mass", paid: { minor: 360, currency: "EUR" }, quantity: { value: 750, unit: "g" } },
    }),
    priceHistoryItem({
      id: "newer-piece",
      purchaseLineId: "piece-line",
      paidMinor: 210,
      observedAt: "2026-11-29T12:00:00.000Z",
      basis: { kind: "piece", paid: { minor: 210, currency: "EUR" }, pieces: 2 },
    }),
    priceHistoryItem({
      id: "earlier-mass",
      purchaseLineId: "mass-line-1",
      paidMinor: 600,
      observedAt: "2026-11-28T12:00:00.000Z",
      basis: { kind: "mass", paid: { minor: 600, currency: "EUR" }, quantity: { value: 1.5, unit: "kg" } },
    }),
    priceHistoryItem({
      id: "oldest-mass",
      purchaseLineId: "mass-line-2",
      paidMinor: 120,
      observedAt: "2026-11-20T12:00:00.000Z",
      basis: { kind: "mass", paid: { minor: 120, currency: "EUR" }, quantity: { value: 500, unit: "g" } },
    }),
  ];
  render(<RestockScreen {...props} />);

  expect(screen.getByText(/Paid · 3,60.*750 g/)).toBeTruthy();
  expect(screen.getByText(/Unit price · 4,80.*\/kg/)).toBeTruthy();
  expect(screen.getByText(/Previous comparable at REWE · 6,00.*for 1.5 kg.*2026-11-28.*4,00.*\/kg.*\+0,80.*\/kg/)).toBeTruthy();
  expect(screen.queryByText(/2026-11-20/)).toBeNull();
});

test("Shopping list shows the latest valid receipt-paid evidence for the exact active product", () => {
  const props = baseProps();
  props.prices = [
    priceHistoryItem({
      id: "older-milk",
      purchaseLineId: "milk-line-old",
      productId: "product-milk",
      paidMinor: 600,
      storeName: "Aldi",
      observedAt: "2026-11-20T12:00:00.000Z",
      basis: { kind: "mass", paid: { minor: 600, currency: "EUR" }, quantity: { value: 1.5, unit: "kg" } },
    }),
    priceHistoryItem({
      id: "newest-milk",
      purchaseLineId: "milk-line-new",
      productId: "product-milk",
      paidMinor: 360,
      storeName: "Aldi",
      observedAt: "2026-11-30T12:00:00.000Z",
      basis: { kind: "mass", paid: { minor: 360, currency: "EUR" }, quantity: { value: 750, unit: "g" } },
    }),
    priceHistoryItem({ id: "yogurt", paidMinor: 249 }),
  ];
  const view = render(<RestockScreen {...props} />);

  expect(screen.getByText(/Last receipt-paid · 3,60.*750 g.*Aldi.*2026-11-30.*4,80.*\/kg/)).toBeTruthy();
  expect(screen.queryByText(/Last receipt-paid · 6,00/)).toBeNull();
  expect(props.onResolve).not.toHaveBeenCalled();

  view.rerender(<RestockScreen {...props} prices={[]} />);
  expect(screen.queryByText(/Last receipt-paid/)).toBeNull();
});

test("Shopping list skips inconsistent latest price evidence and retains the older valid purchase", () => {
  const props = baseProps();
  props.prices = [
    priceHistoryItem({
      id: "bad-newer-milk",
      productId: "product-milk",
      paidMinor: 349,
      observedAt: "2026-12-01T12:00:00.000Z",
      basis: { kind: "package", paid: { minor: 399, currency: "EUR" }, packages: 1 },
    }),
    priceHistoryItem({
      id: "valid-older-milk",
      productId: "product-milk",
      purchaseLineId: "valid-milk-line",
      paidMinor: 299,
      storeName: "REWE",
      observedAt: "2026-11-30T12:00:00.000Z",
      basis: { kind: "package", paid: { minor: 299, currency: "EUR" }, packages: 1 },
    }),
  ];
  render(<RestockScreen {...props} />);

  expect(screen.getByText(/Last receipt-paid · 2,99.*1 package.*REWE.*2026-11-30/)).toBeTruthy();
  expect(screen.queryByText(/Last receipt-paid · 3,49/)).toBeNull();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping compares volume prices in €/l, including price decreases and unchanged unit prices", () => {
  const props = baseProps();
  props.prices = [
    priceHistoryItem({
      id: "latest-volume",
      paidMinor: 300,
      basis: { kind: "volume", paid: { minor: 300, currency: "EUR" }, quantity: { value: 2, unit: "l" } },
    }),
    priceHistoryItem({
      id: "previous-volume",
      purchaseLineId: "volume-line-previous",
      observedAt: "2026-11-20T12:00:00.000Z",
      paidMinor: 100,
      basis: { kind: "volume", paid: { minor: 100, currency: "EUR" }, quantity: { value: 500, unit: "ml" } },
    }),
  ];
  const view = render(<RestockScreen {...props} />);
  expect(screen.getByText(/Unit price · 1,50.*\/l/)).toBeTruthy();
  expect(screen.getByText(/Previous comparable.*1,00.*for 500 ml.*2,00.*\/l.*−0,50.*\/l/)).toBeTruthy();

  props.prices = [
    props.prices[0]!,
    priceHistoryItem({
      id: "previous-same-rate",
      purchaseLineId: "volume-line-same-rate",
      observedAt: "2026-11-20T12:00:00.000Z",
      paidMinor: 75,
      basis: { kind: "volume", paid: { minor: 75, currency: "EUR" }, quantity: { value: 500, unit: "ml" } },
    }),
  ];
  view.rerender(<RestockScreen {...props} />);
  expect(screen.getByText(/Previous comparable.*same unit price/)).toBeTruthy();
});

test("Shopping reports the change between displayed rounded unit prices", () => {
  const props = baseProps();
  props.prices = [
    priceHistoryItem({
      id: "current-fractional-cent",
      paidMinor: 250,
      basis: { kind: "mass", paid: { minor: 250, currency: "EUR" }, quantity: { value: 4, unit: "kg" } },
    }),
    priceHistoryItem({
      id: "previous-fractional-cent",
      purchaseLineId: "previous-fractional-line",
      observedAt: "2026-11-20T12:00:00.000Z",
      paidMinor: 249,
      basis: { kind: "mass", paid: { minor: 249, currency: "EUR" }, quantity: { value: 4, unit: "kg" } },
    }),
  ];
  render(<RestockScreen {...props} />);

  expect(screen.getByText(/Unit price · 0,63.*\/kg/)).toBeTruthy();
  expect(screen.getByText(/Previous comparable.*0,62.*\/kg.*\+0,01.*\/kg/)).toBeTruthy();
});

test("Shopping omits unit comparisons for wrong dimensions and inconsistent paid evidence", () => {
  const props = baseProps();
  props.prices = [
    priceHistoryItem({
      id: "latest-mass",
      paidMinor: 250,
      basis: { kind: "mass", paid: { minor: 250, currency: "EUR" }, quantity: { value: 500, unit: "g" } },
    }),
    priceHistoryItem({
      id: "older-volume",
      purchaseLineId: "volume-line",
      observedAt: "2026-11-28T12:00:00.000Z",
      paidMinor: 400,
      basis: { kind: "volume", paid: { minor: 400, currency: "EUR" }, quantity: { value: 1, unit: "l" } },
    }),
    priceHistoryItem({
      id: "older-wrong-unit",
      purchaseLineId: "wrong-unit-line",
      observedAt: "2026-11-27T12:00:00.000Z",
      paidMinor: 300,
      basis: { kind: "mass", paid: { minor: 300, currency: "EUR" }, quantity: { value: 500, unit: "ml" } },
    }),
    priceHistoryItem({
      id: "older-inconsistent-paid",
      purchaseLineId: "inconsistent-line",
      observedAt: "2026-11-26T12:00:00.000Z",
      paidMinor: 200,
      basis: { kind: "mass", paid: { minor: 199, currency: "EUR" }, quantity: { value: 500, unit: "g" } },
    }),
    priceHistoryItem({
      id: "older-unsafe-unit-price",
      purchaseLineId: "unsafe-unit-price-line",
      observedAt: "2026-11-25T12:00:00.000Z",
      paidMinor: 200,
      basis: { kind: "mass", paid: { minor: 200, currency: "EUR" }, quantity: { value: 1e-20, unit: "kg" } },
    }),
  ];
  render(<RestockScreen {...props} />);

  expect(screen.getByText(/Unit price · 5,00.*\/kg/)).toBeTruthy();
  expect(screen.queryByText(/Previous comparable/)).toBeNull();
});

test("Shopping handles empty recent purchase history while keeping recurring suggestions visible", () => {
  const props = baseProps();
  props.prices = [];
  render(<RestockScreen {...props} />);

  expect(screen.getByText("No recent purchase history to show.")).toBeTruthy();
  expect(screen.getByText("Recurring suggestions")).toBeTruthy();
  expect(screen.getByText("Upcoming based on purchase history")).toBeTruthy();
});

test("restock editors preserve persisted rules even after stock reaches zero", () => {
  expect(restockEditors([], [rule])).toEqual([
    expect.objectContaining({ productId: "product-milk", unit: "piece", rule }),
  ]);
});

test("unknown shopping products can be created beside partial matches, then added after refresh", () => {
  const props = baseProps();
  const view = render(<RestockScreen {...props} />);

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "  Whole   milk  ");
  expect(screen.queryByRole("button", { name: /Create household product/i })).toBeNull();

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "  Fresh   basil  ");
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "2");
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "  For pesto  ");
  fireEvent.press(screen.getByRole("button", { name: "Create household product Fresh basil" }));
  expect(props.onCreateProduct).toHaveBeenCalledWith("Fresh basil");
  expect(props.onAddProduct).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Create and add Fresh basil" }));
  expect(props.onCreateAndAddProduct).toHaveBeenCalledWith(
    "Fresh basil", { value: 2, unit: "piece" }, "For pesto",
  );

  view.rerender(<RestockScreen {...props} products={[...products, {
    id: "manual-product:basil", kind: "generic", displayName: "Fresh basil",
  }]} />);
  expect(screen.queryByRole("button", { name: "Create household product Fresh basil" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Add Fresh basil" }));
  expect(props.onAddProduct).toHaveBeenCalledWith("manual-product:basil", { value: 2, unit: "piece" }, "For pesto");

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "milk");
  expect(screen.getByRole("button", { name: "Create household product milk" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Whole milk already on shopping list" })).toBeDisabled();
});

test("Shopping reveals additional matching household products and resets the result window for new searches", () => {
  const props = baseProps();
  const oatProducts: ProductOption[] = Array.from({ length: 11 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return { id: `oat-${number}`, kind: "generic", displayName: `Oat product ${number}` };
  });
  const view = render(<RestockScreen {...props} products={[...products, ...oatProducts]} />);

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "oat");
  expect(screen.getByText("Showing 8 of 11 matching household products")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add Oat product 09" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Show more matching products" }));
  fireEvent.press(screen.getByRole("button", { name: "Add Oat product 11" }));
  expect(props.onAddProduct).toHaveBeenCalledWith("oat-11", undefined, undefined);
  expect(screen.getByText("Showing 11 of 11 matching household products")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show more matching products" })).toBeNull();

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "oat product 11");
  expect(screen.queryByText(/matching household products/)).toBeNull();
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "oat");
  expect(screen.getByText("Showing 8 of 11 matching household products")).toBeTruthy();
  view.rerender(<RestockScreen {...props} products={[...products, ...oatProducts]} busy />);
  expect(screen.getByRole("button", { name: "Show more matching products" })).toBeDisabled();
});

test("Shopping identifies who added a manual household item", () => {
  const props = baseProps();
  const manualIntent: ShoppingIntent = {
    ...intent,
    origin: { kind: "explicit_user" },
  };
  const view = render(<RestockScreen {...props} intents={[manualIntent]} />);
  expect(screen.getByText("Added by you")).toBeTruthy();

  view.rerender(<RestockScreen {...props} intents={[{ ...manualIntent, createdByMemberId: "member-2" }]} />);
  expect(screen.getByText("Added by another household member")).toBeTruthy();
  expect(screen.queryByText("Added by you")).toBeNull();

  view.rerender(<RestockScreen {...props} intents={[intent]} />);
  expect(screen.queryByText("Added by another household member")).toBeNull();
});

test("manual Shopping product creation validates names and respects busy state", () => {
  const props = baseProps();
  const view = render(<RestockScreen {...props} />);
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "x".repeat(151));
  expect(screen.getByText("Product name must be 150 characters or fewer.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Create household product/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /Create and add/i })).toBeNull();
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "oregano");
  view.rerender(<RestockScreen {...props} busy />);
  expect(screen.getByRole("button", { name: "Create household product oregano" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Create and add oregano" })).toBeDisabled();
  expect(props.onCreateProduct).not.toHaveBeenCalled();
  expect(props.onCreateAndAddProduct).not.toHaveBeenCalled();
});

test("Create and add blocks invalid Shopping details while catalog-only creation remains available", () => {
  const props = baseProps();
  render(<RestockScreen {...props} />);
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "Oregano");
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "0");
  expect(screen.getByRole("button", { name: "Create and add Oregano" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Create household product Oregano" })).toBeEnabled();
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "1,5");
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "x".repeat(1001));
  expect(screen.getByRole("button", { name: "Create and add Oregano" })).toBeDisabled();
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "  Fresh  ");
  fireEvent.press(screen.getByRole("button", { name: "Create and add Oregano" }));
  expect(props.onCreateAndAddProduct).toHaveBeenCalledWith(
    "Oregano", { value: 1.5, unit: "piece" }, "Fresh",
  );
});

test("Shopping finds existing packaged products by barcode without creating numeric catalog entries", () => {
  const props = baseProps();
  render(<RestockScreen {...props} products={[
    { id: "milk-gtin", kind: "packaged", displayName: "Whole milk", barcode: "4006381333931" },
  ]} intents={[]} />);

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "4006381333931");
  expect(screen.getByText("Barcode · 4006381333931")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Add Whole milk" }));
  expect(props.onAddProduct).toHaveBeenCalledWith("milk-gtin", undefined, undefined);
  expect(screen.queryByRole("button", { name: /Create household product/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /Create and add/i })).toBeNull();

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "8711327624511");
  expect(screen.getByText("No matching household barcode. Search Open Food Facts or enter a product name.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Find product by barcode 8711327624511" }));
  expect(props.onFindBarcode).toHaveBeenCalledWith("8711327624511");
  fireEvent.press(screen.getByRole("button", { name: "Find and add barcode 8711327624511" }));
  expect(props.onFindAndAddBarcode).toHaveBeenCalledWith("8711327624511", undefined, undefined);
  expect(screen.queryByRole("button", { name: /Create household product/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /Create and add/i })).toBeNull();
});

test("a zero-padded GTIN matches the same product but a numeric name does not", () => {
  const props = baseProps();
  render(<RestockScreen {...props} intents={[]} products={[
    { id: "legacy-numeric", kind: "generic", displayName: "4006381333931" },
    { id: "long-code", kind: "packaged", displayName: "Long code", barcode: "04006381333931" },
  ]} />);

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "4006381333931");
  expect(screen.queryByRole("button", { name: "Find product by barcode 4006381333931" })).toBeNull();
  expect(screen.getByRole("button", { name: "Add Long code" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Add 4006381333931" })).toBeNull();
});

test("Shopping camera scan fills exact barcode search and offers an existing product", async () => {
  const props = baseProps();
  render(<RestockScreen {...props} intents={[]} products={[
    { id: "milk-gtin", kind: "packaged", displayName: "Milk", barcode: "4006381333931" },
  ]} />);

  fireEvent.press(screen.getByRole("button", { name: "Scan product barcode" }));
  fireEvent(await screen.findByTestId("shopping-barcode-camera"), "barcodeScanned", {
    data: " 4006381333931 ", type: "ean13",
  });
  await waitFor(() => expect(screen.getByLabelText("Shopping product search").props.value).toBe("4006381333931"));
  expect(screen.queryByTestId("shopping-barcode-camera")).toBeNull();
  expect(screen.getByRole("button", { name: "Add Milk" })).toBeEnabled();
});

test("Shopping camera scan expands UPC-E to UPC-A locally before exact lookup", async () => {
  const props = baseProps();
  render(<RestockScreen {...props} intents={[]} />);
  fireEvent.press(screen.getByRole("button", { name: "Scan product barcode" }));
  fireEvent(await screen.findByTestId("shopping-barcode-camera"), "barcodeScanned", {
    data: " 04252614 ", type: "upc_e",
  });

  await waitFor(() => expect(screen.getByLabelText("Shopping product search").props.value).toBe("042100005264"));
  expect(screen.queryByTestId("shopping-barcode-camera")).toBeNull();
  expect(screen.getByRole("button", { name: "Find product by barcode 042100005264" })).toBeEnabled();
});

test("Invalid scans retain the existing search and show a recoverable error", async () => {
  const props = baseProps();
  render(<RestockScreen {...props} intents={[]} />);
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "Oat milk");
  fireEvent.press(screen.getByRole("button", { name: "Scan product barcode" }));
  fireEvent(await screen.findByTestId("shopping-barcode-camera"), "barcodeScanned", {
    data: "04252615", type: "upc_e",
  });
  expect(screen.getByLabelText("Shopping product search").props.value).toBe("Oat milk");
  expect(screen.getByRole("alert").props.children).toContain("check digit");
  fireEvent.press(screen.getByRole("button", { name: "Scan product barcode" }));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent(await screen.findByTestId("shopping-barcode-camera"), "barcodeScanned", {
    data: "04252614", type: "upc_e",
  });
  expect(screen.getByLabelText("Shopping product search").props.value).toBe("042100005264");
});

test("barcode lookup preserves Shopping details and respects busy state", () => {
  const props = baseProps();
  const view = render(<RestockScreen {...props} intents={[]} />);

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "4006381333931");
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "3");
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "  For dinner  ");
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "0");
  expect(screen.getByRole("button", { name: "Find and add barcode 4006381333931" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Find product by barcode 4006381333931" })).toBeEnabled();
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "3");
  fireEvent.press(screen.getByRole("button", { name: "Find product by barcode 4006381333931" }));
  expect(props.onFindBarcode).toHaveBeenCalledWith("4006381333931");
  fireEvent.press(screen.getByRole("button", { name: "Find and add barcode 4006381333931" }));
  expect(props.onFindAndAddBarcode).toHaveBeenCalledWith(
    "4006381333931", { value: 3, unit: "piece" }, "For dinner",
  );

  view.rerender(<RestockScreen {...props} intents={[]} products={[
    ...products, { id: "imported", kind: "packaged", displayName: "Imported milk", barcode: "4006381333931" },
  ]} />);
  expect(screen.queryByRole("button", { name: /Find product by barcode/ })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Add Imported milk" }));
  expect(props.onAddProduct).toHaveBeenCalledWith("imported", { value: 3, unit: "piece" }, "For dinner");

  view.rerender(<RestockScreen {...props} busy intents={[]} />);
  expect(screen.getByRole("button", { name: "Find product by barcode 4006381333931" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Find and add barcode 4006381333931" })).toBeDisabled();
  expect(screen.getByLabelText("Shopping item quantity").props.value).toBe("3");
  expect(screen.getByLabelText("Shopping item note").props.value).toBe("  For dinner  ");
});

test("shopping screen exposes provenance, explicit additions, resolutions, recurring evidence, and minimums", () => {
  const props = baseProps();
  render(<RestockScreen {...props} />);

  expect(screen.getByRole("header", { name: "Shopping" })).toBeTruthy();
  expect(screen.getByText("Need 3×")).toBeTruthy();
  expect(screen.getByText("Source · Minimum stock")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Mark Whole milk bought" }));
  fireEvent.press(screen.getByRole("button", { name: "Remove Whole milk as no longer needed" }));
  fireEvent.press(screen.getByRole("button", { name: "Dismiss Whole milk" }));
  expect(props.onResolve).toHaveBeenNthCalledWith(1, "intent-milk", "completed");
  expect(props.onResolve).toHaveBeenNthCalledWith(2, "intent-milk", "no_longer_needed");
  expect(props.onResolve).toHaveBeenNthCalledWith(3, "intent-milk", "dismissed");

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "yog");
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt" }));
  expect(props.onAddProduct).toHaveBeenNthCalledWith(1, "product-yogurt", undefined, undefined);

  expect(screen.getByText("Upcoming based on purchase history")).toBeTruthy();
  expect(screen.getByText("Evidence · 3 confirmed shopping sessions")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt from recurring suggestion" }));
  expect(props.onAddProduct).toHaveBeenNthCalledWith(2, "product-yogurt", undefined, undefined);

  fireEvent.changeText(screen.getByLabelText("Minimum stock for Whole milk"), "3");
  fireEvent.changeText(screen.getByLabelText("Restock target for Whole milk"), "5");
  fireEvent.press(screen.getByRole("button", { name: "Update minimum" }));
  expect(props.onSave).toHaveBeenCalledWith("product-milk", "piece", 3, 5);

  fireEvent.press(screen.getByRole("button", { name: "Remove minimum" }));
  expect(props.onRemove).toHaveBeenCalledWith("product-milk");
});

test("shopping additions accept optional decimal quantity, selected unit, and trimmed note", () => {
  const props = baseProps();
  render(<RestockScreen {...props} />);

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "yog");
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "1,5");
  fireEvent.press(screen.getByRole("button", { name: "Shopping quantity unit kg" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "  Choose ripe tubs  ");
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt" }));
  expect(props.onAddProduct).toHaveBeenLastCalledWith(
    "product-yogurt", { value: 1.5, unit: "kg" }, "Choose ripe tubs",
  );

  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "0.25");
  fireEvent.press(screen.getByRole("button", { name: "Shopping quantity unit l" }));
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt from recurring suggestion" }));
  expect(props.onAddProduct).toHaveBeenLastCalledWith(
    "product-yogurt", { value: 0.25, unit: "l" }, "Choose ripe tubs",
  );

  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "");
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "   ");
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt" }));
  expect(props.onAddProduct).toHaveBeenLastCalledWith("product-yogurt", undefined, undefined);
});

test("Shopping clears carried-forward details and recovers from invalid entry", () => {
  const props = baseProps();
  render(<RestockScreen {...props} />);
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "yog");
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  expect(screen.getByRole("button", { name: "Clear item details" })).toBeDisabled();

  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "0");
  fireEvent.press(screen.getByRole("button", { name: "Shopping quantity unit kg" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "No longer needed");
  expect(screen.getByRole("button", { name: "Add Yogurt" })).toBeDisabled();

  fireEvent.press(screen.getByRole("button", { name: "Clear item details" }));
  expect(screen.getByLabelText("Shopping item quantity").props.value).toBe("");
  expect(screen.getByLabelText("Shopping item note").props.value).toBe("");
  expect(screen.getByRole("button", { name: "Shopping quantity unit piece" }).props.accessibilityState.selected).toBe(true);
  expect(screen.queryByText("Enter a positive quantity, such as 2 or 1,5.")).toBeNull();
  expect(screen.getByRole("button", { name: "Clear item details" })).toBeDisabled();

  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt" }));
  expect(props.onAddProduct).toHaveBeenCalledWith("product-yogurt", undefined, undefined);
});

test("Shopping search is first, clears independently, and accepts taps with the keyboard open", () => {
  const props = baseProps();
  render(<RestockScreen {...props} />);

  const scrollView = screen.UNSAFE_getByType(ScrollView);
  expect(scrollView.props.keyboardShouldPersistTaps).toBe("handled");
  expect(scrollView.findAllByType(TextInput)[0]?.props.accessibilityLabel).toBe("Shopping product search");
  expect(screen.queryByRole("button", { name: "Clear product search" })).toBeNull();

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "yog");
  expect(screen.getByRole("button", { name: "Add Yogurt" })).toBeEnabled();
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "2");
  fireEvent.press(screen.getByRole("button", { name: "Shopping quantity unit kg" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "Fresh");
  expect(screen.getByRole("button", { name: "Add Yogurt" })).toBeEnabled();

  fireEvent.press(screen.getByRole("button", { name: "Clear product search" }));
  expect(screen.getByLabelText("Shopping product search").props.value).toBe("");
  expect(screen.queryByRole("button", { name: "Clear product search" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add Yogurt" })).toBeNull();
  expect(screen.getByLabelText("Shopping item quantity").props.value).toBe("2");
  expect(screen.getByLabelText("Shopping item note").props.value).toBe("Fresh");
  expect(screen.getByRole("button", { name: "Shopping quantity unit kg" }).props.accessibilityState.selected).toBe(true);
  expect(props.onAddProduct).not.toHaveBeenCalled();

  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "yog");
  fireEvent.press(screen.getByRole("button", { name: "Add Yogurt" }));
  expect(props.onAddProduct).toHaveBeenCalledWith("product-yogurt", { value: 2, unit: "kg" }, "Fresh");
});

test("Shopping exposes matching Add controls before optional details are opened", () => {
  const props = baseProps();
  render(<RestockScreen {...props} />);
  expect(screen.queryByLabelText("Shopping item quantity")).toBeNull();
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "yog");
  expect(screen.getByRole("button", { name: "Add Yogurt" })).toBeEnabled();

  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  expect(screen.getByLabelText("Shopping item quantity")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Hide optional details" }));
  expect(screen.queryByLabelText("Shopping item quantity")).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "2");
  expect(screen.queryByRole("button", { name: "Hide optional details" })).toBeNull();
  expect(screen.getByLabelText("Shopping item quantity").props.value).toBe("2");
  fireEvent.press(screen.getByRole("button", { name: "Clear item details" }));
  fireEvent.press(screen.getByRole("button", { name: "Hide optional details" }));
  expect(screen.queryByLabelText("Shopping item quantity")).toBeNull();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping jumps directly to product entry without submitting an item", () => {
  const scrollTo = jest.spyOn(ScrollView.prototype, "scrollTo").mockImplementation(() => undefined);
  try {
    const props = baseProps();
    render(<RestockScreen {...props} />);

    fireEvent(screen.getByText("Add item"), "layout", { nativeEvent: { layout: { y: 920 } } });
    fireEvent.press(screen.getByRole("button", { name: "Jump to add shopping item" }));

    expect(scrollTo).toHaveBeenCalledWith({ y: 866, animated: true });
    expect(props.onAddProduct).not.toHaveBeenCalled();
    expect(props.onResolve).not.toHaveBeenCalled();
  } finally {
    scrollTo.mockRestore();
  }
});

test("Shopping list filters active items by product name or note and clears independently", () => {
  const props = baseProps();
  render(<RestockScreen {...props} intents={[
    intent,
    { ...intent, id: "intent-yogurt", productId: "product-yogurt", productName: "Yogurt", origin: { kind: "explicit_user", note: "Weekend" } },
  ]} />);

  expect(screen.queryByPlaceholderText("Find an item or note in your list")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));

  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "weekend");
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Mark Whole milk bought" })).toBeNull();
  expect(screen.getByText("Showing 1 of 2 shopping items")).toBeTruthy();

  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "unlisted");
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();
  expect(screen.getByText("Add item")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Clear shopping list filter" }));
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping filters to items without recorded pantry stock alongside existing list filters", () => {
  const props = baseProps();
  render(<RestockScreen {...props} intents={[
    intent,
    { ...intent, id: "intent-yogurt", productId: "product-yogurt", productName: "Yogurt", origin: { kind: "explicit_user", note: "Weekend" } },
  ]} />);

  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));
  fireEvent.press(screen.getByRole("button", { name: "Show pantry review filters" }));
  const stockFilter = screen.getByRole("button", { name: "Show only items without recorded pantry stock" });
  expect(stockFilter.props.accessibilityState.selected).toBe(false);
  fireEvent.press(stockFilter);
  expect(stockFilter.props.accessibilityState.selected).toBe(true);
  expect(screen.queryByRole("button", { name: "Mark Whole milk bought" })).toBeNull();
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(screen.getByText("Showing 1 of 2 shopping items")).toBeTruthy();

  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "milk");
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Clear shopping list filter" }));
  expect(stockFilter.props.accessibilityState.selected).toBe(false);
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
});

test("Shopping re-evaluates the no-recorded-stock filter as pantry lots change", () => {
  const props = baseProps();
  const intents = [intent, { ...intent, id: "intent-yogurt", productId: "product-yogurt", productName: "Yogurt" }];
  const view = render(<RestockScreen {...props} intents={intents} />);
  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));
  fireEvent.press(screen.getByRole("button", { name: "Show pantry review filters" }));
  fireEvent.press(screen.getByRole("button", { name: "Show only items without recorded pantry stock" }));
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();

  view.rerender(<RestockScreen {...props} intents={intents} pantry={[
    ...pantry,
    { ...pantry[0]!, lotId: "yogurt-stock", productId: "product-yogurt", remaining: 3 },
  ]} />);
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();

  view.rerender(<RestockScreen {...props} intents={intents} pantry={[
    ...pantry,
    { ...pantry[0]!, lotId: "empty-yogurt", productId: "product-yogurt", remaining: 0 },
    { ...pantry[0]!, lotId: "invalid-yogurt", productId: "product-yogurt", remaining: Number.POSITIVE_INFINITY },
  ]} />);
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Hide shopping list filter" }));
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping compares compatible unflagged lot quantities without treating flagged stock as coverage", () => {
  const props = baseProps();
  const lot = pantry[0]!;
  const mass = { ...intent, id: "mass", productId: "flour", productName: "Flour", quantity: { value: 0.75, unit: "kg" as const } };
  const volume = { ...intent, id: "volume", productId: "juice", productName: "Juice", quantity: { value: 0.5, unit: "l" as const } };
  const incompatible = { ...intent, id: "incompatible", productId: "eggs", productName: "Eggs", quantity: { value: 100, unit: "g" as const } };
  render(<RestockScreen {...props} intents={[intent, mass, volume, incompatible]} pantry={[
    { ...lot, remaining: 2 },
    { ...lot, lotId: "spoiled", remaining: 4, freshnessAssessment: { assessment: "spoiled", assessedAt: "2026-12-01T10:00:00Z" }, effectiveExpiry: { date: "2000-01-01", basis: ["printed_expiry"] } },
    { ...lot, lotId: "expired", remaining: 1, effectiveExpiry: { date: "2000-01-01", basis: ["printed_expiry"] } },
    { ...lot, lotId: "same-name-other-product", productId: "other-milk", remaining: 1000 },
    { ...lot, lotId: "mass-one", productId: "flour", unit: "g", remaining: 250 },
    { ...lot, lotId: "mass-two", productId: "flour", unit: "g", remaining: 500 },
    { ...lot, lotId: "mass-spoiled", productId: "flour", unit: "g", remaining: 900, freshnessAssessment: { assessment: "spoiled", assessedAt: "2026-12-01T10:00:00Z" } },
    { ...lot, lotId: "volume-fresh", productId: "juice", unit: "ml", remaining: 100 },
    { ...lot, lotId: "volume-expired", productId: "juice", unit: "ml", remaining: 500, effectiveExpiry: { date: "2000-01-01", basis: ["printed_expiry"] } },
    { ...lot, lotId: "eggs", productId: "eggs", unit: "piece", remaining: 2 },
    { ...lot, lotId: "invalid-flour", productId: "flour", unit: "g", remaining: Number.POSITIVE_INFINITY },
    { ...lot, lotId: "zero-flour", productId: "flour", unit: "g", remaining: 0 },
  ]} />);

  expect(screen.getByText("Potential coverage · 2× unflagged vs 3× requested · below requested quantity, verify freshness")).toBeTruthy();
  expect(screen.getByText("Potential coverage · 750 g unflagged vs 750 g requested · enough by quantity, verify freshness")).toBeTruthy();
  expect(screen.getByText("Potential coverage · 100 ml unflagged vs 500 ml requested · below requested quantity, verify freshness")).toBeTruthy();
  expect(screen.getByText("Potential coverage unknown · recorded pantry units differ from the request")).toBeTruthy();
  expect(screen.getByText("Check freshness · 1 lot marked spoiled · 1 lot past effective expiry")).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping refreshes potential coverage and declines incomplete or unrepresentable comparisons", () => {
  const props = baseProps();
  const view = render(<RestockScreen {...props} />);
  expect(screen.getByText("Potential coverage · 1× unflagged vs 3× requested · below requested quantity, verify freshness")).toBeTruthy();

  view.rerender(<RestockScreen {...props} pantry={[{ ...pantry[0]!, remaining: 4 }]} />);
  expect(screen.getByText("Potential coverage · 4× unflagged vs 3× requested · enough by quantity, verify freshness")).toBeTruthy();

  view.rerender(<RestockScreen {...props} intents={[{ ...intent, quantity: null, quantityStatus: "incomplete" }]} />);
  expect(screen.queryByText(/^Potential coverage/)).toBeNull();
  view.rerender(<RestockScreen {...props} intents={[{ ...intent, quantityStatus: "incomplete" }]} />);
  expect(screen.queryByText(/^Potential coverage/)).toBeNull();

  view.rerender(<RestockScreen {...props} intents={[{ ...intent, quantity: { value: Number.MAX_VALUE, unit: "piece" } }]} />);
  expect(screen.getByText("Potential coverage unknown · check shopping quantity")).toBeTruthy();
  view.rerender(<RestockScreen {...props} pantry={[{ ...pantry[0]!, remaining: 4, freshnessAssessment: { assessment: "spoiled", assessedAt: "2026-12-01T10:00:00Z" } }]} />);
  expect(screen.getByText("Potential coverage · 0× unflagged vs 3× requested · below requested quantity, verify freshness")).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
});

test("Shopping filters exact requests with potentially sufficient unflagged stock and keeps requests intact", () => {
  const props = baseProps();
  const flour: ShoppingIntent = {
    ...intent, id: "flour", productId: "flour", productName: "Flour",
    origin: { kind: "explicit_user" }, quantity: { value: 0.75, unit: "kg" },
  };
  const estimated: ShoppingIntent = {
    ...intent, id: "estimated", productId: "estimated", productName: "Estimated flour",
    quantity: { value: 100, unit: "g" }, quantityStatus: "estimated",
  };
  const noStock: ShoppingIntent = { ...intent, id: "yogurt", productId: "product-yogurt", productName: "Yogurt" };
  const intents = [intent, flour, estimated, noStock];
  const stocked = [
    ...pantry,
    { ...pantry[0]!, lotId: "flour-one", productId: "flour", unit: "g" as const, remaining: 1000 },
    { ...pantry[0]!, lotId: "estimated-one", productId: "estimated", unit: "g" as const, remaining: 500 },
  ];
  const view = render(<RestockScreen {...props} intents={intents} pantry={stocked} />);

  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));
  fireEvent.press(screen.getByRole("button", { name: "Show pantry review filters" }));
  const coverageFilter = screen.getByRole("button", { name: "Show items potentially covered by pantry stock" });
  fireEvent.press(coverageFilter);
  expect(coverageFilter.props.accessibilityState.selected).toBe(true);
  expect(screen.getByRole("button", { name: "Mark Flour bought" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Mark Estimated flour bought" })).toBeNull();
  expect(screen.getByText("Showing 1 of 4 shopping items")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Show automatic items" }));
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Show household additions" }));
  expect(screen.getByRole("button", { name: "Mark Flour bought" })).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "milk");
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "");

  view.rerender(<RestockScreen {...props} intents={intents} pantry={stocked.map((lot) => (
    lot.productId === "flour" ? { ...lot, remaining: 0 } : lot
  ))} />);
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Show all sources" }));
  fireEvent.press(screen.getByRole("button", { name: "Show only items without recorded pantry stock" }));
  expect(coverageFilter.props.accessibilityState.selected).toBe(false);
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Hide shopping list filter" }));
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Mark Flour bought" })).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping freshness review finds flagged lots by exact product and responds to pantry updates", () => {
  const props = baseProps();
  const yogurt: ShoppingIntent = { ...intent, id: "yogurt", productId: "yogurt", productName: "Yogurt", origin: { kind: "explicit_user" } };
  const oats: ShoppingIntent = { ...intent, id: "oats", productId: "oats", productName: "Oats" };
  const intents = [intent, yogurt, oats];
  const markedSpoiled: PantryItem = {
    ...pantry[0]!, lotId: "spoiled", remaining: 2,
    freshnessAssessment: { assessment: "spoiled", assessedAt: "2026-12-01T10:00:00Z" },
  };
  const expired: PantryItem = {
    ...pantry[0]!, lotId: "expired", productId: "yogurt", remaining: 3,
    effectiveExpiry: { date: "2000-01-01", basis: ["printed_expiry"] },
  };
  const view = render(<RestockScreen {...props} intents={intents} pantry={[
    markedSpoiled,
    expired,
    { ...markedSpoiled, lotId: "different-product", productId: "oats", displayName: "Whole milk", remaining: 0 },
    { ...markedSpoiled, lotId: "invalid-product", productId: "oats", remaining: Number.POSITIVE_INFINITY },
  ]} />);

  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));
  fireEvent.press(screen.getByRole("button", { name: "Show pantry review filters" }));
  const freshnessFilter = screen.getByRole("button", { name: "Show items with spoiled or expired pantry lots" });
  fireEvent.press(freshnessFilter);
  expect(freshnessFilter.props.accessibilityState.selected).toBe(true);
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Mark Oats bought" })).toBeNull();
  expect(screen.getByText("Showing 2 of 3 shopping items")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Show household additions" }));
  expect(screen.queryByRole("button", { name: "Mark Whole milk bought" })).toBeNull();
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "milk");
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Show all sources" }));
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "");
  view.rerender(<RestockScreen {...props} intents={intents} pantry={[
    { ...markedSpoiled, remaining: 0 },
    { ...expired, effectiveExpiry: { date: "2999-01-01", basis: ["printed_expiry"] } },
  ]} />);
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Show only items without recorded pantry stock" }));
  expect(freshnessFilter.props.accessibilityState.selected).toBe(false);
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Hide shopping list filter" }));
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping identifies pantry lots expiring in seven local calendar days without changing requests", () => {
  const props = baseProps();
  const dateAfter = (days: number) => {
    const now = new Date();
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  const yogurt: ShoppingIntent = { ...intent, id: "yogurt", productId: "product-yogurt", productName: "Yogurt", origin: { kind: "explicit_user" } };
  const oats: ShoppingIntent = { ...intent, id: "oats", productId: "oats", productName: "Oats" };
  const expiring = (lotId: string, productId: string, days: number, remaining = 1): PantryItem => ({
    ...pantry[0]!, lotId, productId, remaining,
    effectiveExpiry: { date: dateAfter(days), basis: ["printed_expiry"] },
  });
  const pantryLots = [
    expiring("milk-today", "product-milk", 0),
    expiring("milk-seven-days", "product-milk", 7),
    expiring("yogurt-soon", "product-yogurt", 3),
    expiring("oats-eight-days", "oats", 8),
    expiring("oats-expired", "oats", -1),
    expiring("oats-spoiled", "oats", 2),
    expiring("oats-empty", "oats", 1, 0),
    expiring("oats-invalid", "oats", 1, Number.POSITIVE_INFINITY),
  ];
  pantryLots[5] = {
    ...pantryLots[5]!, freshnessAssessment: { assessment: "spoiled", assessedAt: "2026-12-01T10:00:00Z" },
  };
  const intents = [intent, yogurt, oats];
  const view = render(<RestockScreen {...props} intents={intents} pantry={pantryLots} />);

  expect(screen.getByText("Expiry approaching · 2 pantry lots due within 7 days · verify date and freshness")).toBeTruthy();
  expect(screen.getByText("Expiry approaching · 1 pantry lot due within 7 days · verify date and freshness")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));
  fireEvent.press(screen.getByRole("button", { name: "Show pantry review filters" }));
  const expiryFilter = screen.getByRole("button", { name: "Show items with pantry lots expiring within 7 days" });
  fireEvent.press(expiryFilter);
  expect(expiryFilter.props.accessibilityState.selected).toBe(true);
  expect(screen.getByText("Showing 2 of 3 shopping items")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Mark Oats bought" })).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Show household additions" }));
  expect(screen.getByText("Showing 1 of 3 shopping items")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "milk");
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "");
  fireEvent.press(screen.getByRole("button", { name: "Show all sources" }));

  view.rerender(<RestockScreen {...props} intents={intents} pantry={pantryLots.map((lot) => (
    lot.productId === "product-milk" || lot.productId === "product-yogurt"
      ? { ...lot, remaining: 0 } : lot
  ))} />);
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Show items with spoiled or expired pantry lots" }));
  expect(expiryFilter.props.accessibilityState.selected).toBe(false);
  expect(screen.getByRole("button", { name: "Mark Oats bought" })).toBeTruthy();
  fireEvent.press(expiryFilter);
  fireEvent.press(screen.getByRole("button", { name: "Clear shopping list filter" }));
  expect(expiryFilter.props.accessibilityState.selected).toBe(false);
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  fireEvent.press(expiryFilter);
  fireEvent.press(screen.getByRole("button", { name: "Hide shopping list filter" }));
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping explains separate recipe shortages without recalculating their sum or counting paths as meals", () => {
  const props = baseProps();
  const milk = {
    productId: intent.productId, recipe: { id: "pancakes", version: 2 }, servings: 3, scale: 1.5,
    ingredientPath: ["batter", "milk"],
    availability: { status: "exact", missing: { value: 100, unit: "ml" } },
    shoppingConversion: { status: "exact", output: { value: 0.1, unit: "l" } },
  };
  const request: ShoppingIntent = {
    ...intent, quantity: { value: 0.2, unit: "l" }, unit: "l", quantityStatus: "estimated",
    origin: { kind: "recipe", contributions: [
      milk,
      { ...milk, ingredientPath: ["sauce", "milk"], availability: { ...milk.availability, status: "estimated" } },
    ] },
  };
  const stock: PantryItem[] = [{ ...pantry[0]!, remaining: 200, acquired: 200, unit: "ml" }];
  const view = render(<RestockScreen {...props} intents={[request]} pantry={stock} />);
  expect(screen.getByText("Need 0.2 l")).toBeTruthy();
  expect(screen.getByText("Sum of separately added shortages")).toBeTruthy();
  expect(screen.queryByText(/^Potential coverage/)).toBeNull();
  expect(screen.getByText(/recipes can share the same stock/i)).toBeTruthy();
  expect(screen.getByText("pancakes v2 · 3 servings · 1.5× · batter › milk · 100 ml → 0.1 l")).toBeTruthy();
  expect(screen.getByText("pancakes v2 · 3 servings · 1.5× · sauce › milk · 100 ml → 0.1 l · estimated")).toBeTruthy();
  expect(screen.getByText("Quantity status · estimated")).toBeTruthy();
  expect(screen.queryByText(/2 (meals|recipes)/i)).toBeNull();

  const soup = { ...milk, recipe: { id: "soup", version: 1 }, ingredientPath: ["milk"] };
  view.rerender(<RestockScreen {...props} intents={[{
    ...request, origin: { kind: "recipe", contributions: [milk, soup] },
  }]} />);
  expect(screen.getByText(/soup v1 · 3 servings/)).toBeTruthy();
  expect(screen.getByText(/pancakes v2 · 3 servings/)).toBeTruthy();
  expect(screen.getByText("Need 0.2 l")).toBeTruthy();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
});

test("Shopping shows an incomplete single recipe gap and falls back to the recorded row for malformed detail", () => {
  const props = baseProps();
  const gap = {
    productId: intent.productId, recipe: { id: "cake", version: 1 }, servings: 1, scale: 1,
    ingredientPath: ["milk"], availability: { status: "exact", missing: { value: 1, unit: "piece" } },
    shoppingConversion: { status: "incomplete", output: null },
  };
  const view = render(<RestockScreen {...props} intents={[{
    ...intent, quantity: null, unit: "l", quantityStatus: "incomplete", origin: { kind: "recipe", contributions: [gap] },
  }]} />);
  expect(screen.getByText("cake v1 · 1 serving · 1× · milk · 1× · incomplete")).toBeTruthy();
  expect(screen.queryByText("Sum of separately added shortages")).toBeNull();
  for (const contributions of [null, {}, [null], [gap, { ...gap, ingredientPath: [{}] }], [{ ...gap, productId: "other" }]]) {
    view.rerender(<RestockScreen {...props} intents={[{ ...intent, origin: { kind: "recipe", contributions } }]} />);
    expect(screen.getByText("Need 3×")).toBeTruthy();
    expect(screen.getByText("Source · Recipe plan")).toBeTruthy();
    expect(screen.queryByText(/cake v1|Sum of separately added shortages/)).toBeNull();
  }
});

test("Shopping compares deliberate exact requests with compatible recorded stock without rewriting derived needs", () => {
  const props = baseProps();
  const flour: ShoppingIntent = {
    ...intent, id: "manual-flour", productId: "flour", productName: "Flour",
    origin: { kind: "explicit_user" }, quantity: { value: 1.25, unit: "kg" },
  };
  const recipe: ShoppingIntent = {
    ...flour, id: "recipe-flour", productName: "Recipe flour", origin: { kind: "recipe" },
  };
  const stock: PantryItem[] = [
    { ...pantry[0]!, lotId: "flour-unflagged", productId: "flour", unit: "g", remaining: 500 },
    { ...pantry[0]!, lotId: "flour-spoiled", productId: "flour", unit: "g", remaining: 250,
      freshnessAssessment: { assessment: "spoiled", assessedAt: "2026-12-01T10:00:00Z" } },
  ];
  const view = render(<RestockScreen {...props} intents={[flour, recipe]} pantry={stock} />);

  expect(screen.getByText("Recorded gap · 750 g not covered by unflagged pantry stock · verify quantity and freshness")).toBeTruthy();
  // The recipe amount is already a shortage. Comparing it with the same stock counts it twice.
  expect(screen.getAllByText(/Potential coverage · 500 g unflagged/)).toHaveLength(1);

  view.rerender(<RestockScreen {...props} intents={[flour, recipe]} pantry={[
    ...stock, { ...stock[0]!, lotId: "unconverted-flour-pieces", unit: "piece", remaining: 1 },
  ]} />);
  expect(screen.queryByText(/^Recorded gap/)).toBeNull();

  // Spoiled stock in another unit cannot cover the household request.
  view.rerender(<RestockScreen {...props} intents={[flour, recipe]} pantry={[
    ...stock, { ...stock[1]!, lotId: "spoiled-flour-pieces", unit: "piece", remaining: 1 },
  ]} />);
  expect(screen.getByText("Recorded gap · 750 g not covered by unflagged pantry stock · verify quantity and freshness")).toBeTruthy();

  view.rerender(<RestockScreen {...props} intents={[flour, recipe]} pantry={[
    { ...stock[0]!, remaining: 1500 }, stock[1]!,
  ]} />);
  expect(screen.queryByText(/^Recorded gap/)).toBeNull();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping reviews only comparable exact household gaps and resets without recording actions", () => {
  const props = baseProps();
  const manual = (id: string, productId: string, productName: string, value: number, unit: "piece" | "g" | "ml" = "piece"): ShoppingIntent => ({
    ...intent, id, productId, productName, origin: { kind: "explicit_user" },
    quantity: { value, unit },
  });
  const yogurt = manual("yogurt", "product-yogurt", "Yogurt", 2);
  const juice = manual("juice", "juice", "Juice", 500, "ml");
  const estimated = { ...manual("estimated", "estimated", "Estimated", 3), quantityStatus: "estimated" as const };
  const invalid = manual("invalid", "invalid", "Invalid", Number.MAX_VALUE);
  const tooSmall = manual("tiny", "tiny", "Tiny", 0.001);
  const missing = { ...manual("missing", "missing", "Missing", 3), quantity: null, quantityStatus: "incomplete" as const };
  const recipe = { ...manual("recipe", "recipe", "Recipe", 5), origin: { kind: "recipe" as const } };
  const intents = [intent, yogurt, juice, estimated, invalid, missing, recipe, tooSmall];
  const stock: PantryItem[] = [
    ...pantry,
    { ...pantry[0]!, lotId: "juice-pieces", productId: "juice", remaining: 3 },
  ];
  const view = render(<RestockScreen {...props} intents={intents} pantry={stock} />);
  expect(screen.getByText("Recorded gap · 2× not covered by unflagged pantry stock · verify quantity and freshness")).toBeTruthy();
  expect(screen.queryByText("Recorded gap · 500 ml not covered by unflagged pantry stock · verify quantity and freshness")).toBeNull();
  expect(screen.queryByText("Recorded gap · 0× not covered by unflagged pantry stock · verify quantity and freshness")).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));
  expect(screen.queryByRole("button", { name: "Show household shopping requests with a recorded pantry gap" })).toBeNull();
  expect(screen.getByRole("button", { name: "Show household additions" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Show pantry review filters" }));
  let gapFilter = screen.getByRole("button", { name: "Show household shopping requests with a recorded pantry gap" });
  fireEvent.press(gapFilter);
  expect(gapFilter.props.accessibilityState.selected).toBe(true);
  expect(screen.getByText("Showing 1 of 8 shopping items")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Hide pantry review filters" }));
  expect(screen.getByText("Pantry review filters ▾ · 1 selected")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show household shopping requests with a recorded pantry gap" })).toBeNull();
  expect(screen.getByText("Showing 1 of 8 shopping items")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Show pantry review filters" }));
  gapFilter = screen.getByRole("button", { name: "Show household shopping requests with a recorded pantry gap" });
  expect(gapFilter.props.accessibilityState.selected).toBe(true);
  expect(screen.getByRole("button", { name: "Mark Yogurt bought" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Mark Whole milk bought" })).toBeNull();
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "milk");
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "");

  view.rerender(<RestockScreen {...props} intents={intents} pantry={[
    ...stock, { ...pantry[0]!, lotId: "yogurt-stock", productId: "product-yogurt", remaining: 2 },
  ]} />);
  expect(screen.getByText("No shopping items match this filter.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Clear shopping list filter" }));
  expect(gapFilter.props.accessibilityState.selected).toBe(false);
  fireEvent.press(gapFilter);
  fireEvent.press(screen.getByRole("button", { name: "Hide shopping list filter" }));
  expect(screen.getByRole("button", { name: "Mark Whole milk bought" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));
  expect(screen.getByRole("button", { name: "Show pantry review filters" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show household shopping requests with a recorded pantry gap" })).toBeNull();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(props.onAddProduct).not.toHaveBeenCalled();
});

test("Shopping organizes manual and automatic sources and orders names without changing intents", () => {
  const props = baseProps();
  const intents: ShoppingIntent[] = [
    intent,
    { ...intent, id: "intent-yogurt", productId: "product-yogurt", productName: "Yogurt", origin: { kind: "explicit_user" } },
    { ...intent, id: "intent-apples", productId: "product-apples", productName: "Apples", origin: { kind: "recipe" } },
  ];
  render(<RestockScreen {...props} intents={intents} />);

  const visibleNames = () => screen.getAllByRole("button", { name: /^Mark .* bought$/ })
    .map((button) => button.props.accessibilityLabel);

  expect(visibleNames()).toEqual(["Mark Whole milk bought", "Mark Yogurt bought", "Mark Apples bought"]);
  fireEvent.press(screen.getByRole("button", { name: "Sort shopping A–Z" }));
  expect(visibleNames()).toEqual(["Mark Apples bought", "Mark Whole milk bought", "Mark Yogurt bought"]);

  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));
  fireEvent.press(screen.getByRole("button", { name: "Show household additions" }));
  expect(visibleNames()).toEqual(["Mark Yogurt bought"]);
  expect(screen.getByText("Showing 1 of 3 shopping items")).toBeTruthy();

  fireEvent.press(screen.getByRole("button", { name: "Show automatic items" }));
  expect(visibleNames()).toEqual(["Mark Apples bought", "Mark Whole milk bought"]);

  fireEvent.press(screen.getByRole("button", { name: "Clear shopping list filter" }));
  expect(visibleNames()).toEqual(["Mark Apples bought", "Mark Whole milk bought", "Mark Yogurt bought"]);
  fireEvent.press(screen.getByRole("button", { name: "Show automatic items" }));

  fireEvent.press(screen.getByRole("button", { name: "Hide shopping list filter" }));
  expect(visibleNames()).toEqual(["Mark Apples bought", "Mark Whole milk bought", "Mark Yogurt bought"]);
  fireEvent.press(screen.getByRole("button", { name: "Use shopping list order" }));
  expect(visibleNames()).toEqual(["Mark Whole milk bought", "Mark Yogurt bought", "Mark Apples bought"]);
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(intents.map((item) => item.id)).toEqual(["intent-milk", "intent-yogurt", "intent-apples"]);
});

test("Shopping edits existing manual item details and can clear them without resolving the item", () => {
  const props = baseProps();
  const manualIntent: ShoppingIntent = { ...intent, origin: { kind: "explicit_user", note: "Original" } };
  render(<RestockScreen {...props} intents={[manualIntent]} />);

  fireEvent.press(screen.getByRole("button", { name: "Edit Whole milk shopping details" }));
  fireEvent.changeText(screen.getByLabelText("Edit quantity for Whole milk"), "1,5");
  fireEvent.press(screen.getByRole("button", { name: "Edit unit kg for Whole milk" }));
  fireEvent.changeText(screen.getByLabelText("Edit note for Whole milk"), "  Fresh  ");
  fireEvent.press(screen.getByRole("button", { name: "Save Whole milk shopping details" }));

  expect(props.onEdit).toHaveBeenCalledWith("intent-milk", manualIntent.updatedAt, { value: 1.5, unit: "kg" }, "Fresh");
  expect(props.onResolve).not.toHaveBeenCalled();

  fireEvent.press(screen.getByRole("button", { name: "Edit Whole milk shopping details" }));
  fireEvent.changeText(screen.getByLabelText("Edit quantity for Whole milk"), "");
  fireEvent.changeText(screen.getByLabelText("Edit note for Whole milk"), "");
  fireEvent.press(screen.getByRole("button", { name: "Save Whole milk shopping details" }));
  expect(props.onEdit).toHaveBeenLastCalledWith("intent-milk", manualIntent.updatedAt, null, null);
});

test("Shopping prevents invalid detail edits and preserves generated intent provenance", () => {
  const props = baseProps();
  const manualIntent: ShoppingIntent = { ...intent, origin: { kind: "explicit_user" } };
  render(<RestockScreen {...props} intents={[manualIntent, { ...intent, id: "generated", origin: { kind: "recipe" } }]} />);

  expect(screen.queryByRole("button", { name: "Edit generated shopping details" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Edit Whole milk shopping details" }));
  fireEvent.changeText(screen.getByLabelText("Edit quantity for Whole milk"), "-3");
  expect(screen.getByRole("button", { name: "Save Whole milk shopping details" })).toBeDisabled();
  fireEvent.press(screen.getByRole("button", { name: "Cancel editing Whole milk" }));
  expect(props.onEdit).not.toHaveBeenCalled();
});

test("Shopping without active items shows product entry without a jump link", () => {
  render(<RestockScreen {...baseProps()} intents={[]} />);
  expect(screen.queryByRole("button", { name: "Jump to add shopping item" })).toBeNull();
  expect(screen.getByText("Add item")).toBeTruthy();
});

test("Shopping header reserves space for Kitchen navigation when text grows", () => {
  const props = baseProps();
  render(<RestockScreen {...props} />);

  expect(StyleSheet.flatten(screen.getByRole("header", { name: "Shopping" }).parent?.parent?.props.style))
    .toEqual(expect.objectContaining({ flex: 1, minWidth: 0 }));
  const backButton = screen.getByRole("button", { name: "Back to Kitchen" });
  expect(StyleSheet.flatten(backButton.props.style))
    .toEqual(expect.objectContaining({ flexShrink: 0, marginLeft: 8 }));

  fireEvent.press(backButton);
  expect(props.onBack).toHaveBeenCalledTimes(1);
});

test("invalid Shopping details block search and recurring additions without losing entered text", () => {
  const props = baseProps();
  render(<RestockScreen {...props} />);
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "yog");
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));

  for (const invalid of ["0", "-2", "abc", "1e2", "2.3.4"]) {
    fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), invalid);
    expect(screen.getByRole("button", { name: "Add Yogurt" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add Yogurt from recurring suggestion" })).toBeDisabled();
  }
  expect(screen.getByText("Enter a positive quantity, such as 2 or 1,5.")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Shopping item quantity"), "2");
  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "a".repeat(1001));
  expect(screen.getByRole("button", { name: "Add Yogurt" })).toBeDisabled();
  expect(screen.getByText("Note must be 1,000 characters or fewer.")).toBeTruthy();
  expect(props.onAddProduct).not.toHaveBeenCalled();

  fireEvent.changeText(screen.getByLabelText("Shopping item note"), "a".repeat(1000));
  expect(screen.getByRole("button", { name: "Add Yogurt" })).toBeEnabled();
});

test("Shopping add controls respect busy state and already-active intents", () => {
  const props = { ...baseProps(), busy: true };
  const view = render(<RestockScreen {...props} />);
  expect(screen.getByRole("button", { name: "Set optional details" })).toBeDisabled();
  view.rerender(<RestockScreen {...props} busy={false} />);
  fireEvent.press(screen.getByRole("button", { name: "Set optional details" }));
  view.rerender(<RestockScreen {...props} />);
  expect(screen.getByLabelText("Shopping item quantity").props.editable).toBe(false);
  expect(screen.getByLabelText("Shopping item note").props.editable).toBe(false);
  expect(screen.getByRole("button", { name: "Shopping quantity unit g" })).toBeDisabled();
  view.rerender(<RestockScreen {...props} busy={false} />);
  fireEvent.changeText(screen.getByLabelText("Shopping product search"), "milk");
  expect(screen.getByRole("button", { name: "Whole milk already on shopping list" })).toBeDisabled();
});

test("Shopping list renders explicit quantity and note", () => {
  render(<RestockScreen {...baseProps()} intents={[{
    ...intent,
    origin: { kind: "explicit_user", note: "Organic please" },
    quantity: { value: 250, unit: "g" },
    unit: "g",
  }]} />);
  expect(screen.getByText("Need 250 g")).toBeTruthy();
  expect(screen.getByText("Organic please")).toBeTruthy();
  expect(screen.getByText("Source · Household addition")).toBeTruthy();
});

test("Shopping retries pending changes in place and leaves failed changes for Kitchen review", () => {
  const props = { ...baseProps(), recoveryNeeded: true, pendingChanges: 2 };
  const view = render(<RestockScreen {...props} />);
  expect(screen.getByText("A shopping change is queued. Retry it here, or review its details in Kitchen.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Retry queued changes · 2" }));
  expect(props.onRetryQueuedChanges).toHaveBeenCalledTimes(1);

  view.rerender(<RestockScreen {...props} busy />);
  expect(screen.getByRole("button", { name: "Retry queued changes · 2" })).toBeDisabled();

  view.rerender(<RestockScreen {...props} busy={false} pendingChanges={0} />);
  expect(screen.queryByRole("button", { name: "Retry queued changes · 2" })).toBeNull();
  expect(screen.getByText("Resolve the queued shopping change in Kitchen before submitting another.")).toBeTruthy();
});

test("Shopping offers explicit recovery for a confirmed duplicate addition", () => {
  const onKeepExistingItem = jest.fn();
  const props = {
    ...baseProps(),
    recoveryNeeded: true,
    duplicateAddFailed: true,
    pendingChanges: 0,
    onKeepExistingItem,
  };
  const view = render(<RestockScreen {...props} />);

  expect(screen.getByText(/already on the household Shopping list/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Retry queued changes/ })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Keep existing item and continue" }));
  expect(onKeepExistingItem).toHaveBeenCalledTimes(1);

  view.rerender(<RestockScreen {...props} busy />);
  expect(screen.getByRole("button", { name: "Keep existing item and continue" })).toBeDisabled();
});

test("restock editor clears the removed persisted minimum", () => {
  const props = {
    ...baseProps(),
    rules: [rule],
    intents: [] as ShoppingIntent[],
    recurringSuggestions: [] as RecurringShoppingSuggestion[],
  };
  const view = render(<RestockScreen {...props} />);

  fireEvent.changeText(screen.getByLabelText("Minimum stock for Whole milk"), "3");
  view.rerender(<RestockScreen {...props} rules={[]} />);

  expect(screen.getByLabelText("Minimum stock for Whole milk").props.value).toBe("");
});

test("invalid and restricted identifiers cannot drive automatic Shopping matches", () => {
  render(<RestockScreen {...baseProps()} intents={[]} products={[
    { id: "local", kind: "packaged", displayName: "Local pack", barcode: "22160195" },
  ]} />);
  for (const code of ["22160195", "4006381333932", "0000022160195"]) {
    fireEvent.changeText(screen.getByLabelText("Shopping product search"), code);
    expect(screen.getByText(/retailer-local barcode/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Find and add barcode|Add Local pack/ })).toBeNull();
  }
});

test("Shopping estimates the visible list from receipt prices and shows partial coverage without changing requests", () => {
  const props = baseProps();
  const prices = [
    priceHistoryItem({ productId: intent.productId, paidMinor: 250,
      basis: { kind: "piece", paid: { minor: 250, currency: "EUR" }, pieces: 2 } }),
    priceHistoryItem({ id: "yogurt", purchaseLineId: "yogurt-line" }),
  ];
  const yogurt: ShoppingIntent = { ...intent, id: "yogurt", productId: "product-yogurt", productName: "Yogurt" };
  const view = render(<RestockScreen {...props} intents={[intent, yogurt]} prices={prices} />);
  expect(screen.queryByText(/Estimated subtotal/)).toBeNull();
  fireEvent.press(screen.getByLabelText("Estimate shopping cost"));
  expect(screen.getByText(/Estimated subtotal · 3,75.*€/)).toBeTruthy();
  expect(screen.getByText(/1 of 2 visible items priced/)).toBeTruthy();
  expect(screen.getByText(/Estimated cost · 3,75.*€/)).toBeTruthy();
  expect(screen.getByText(/Excluded · No comparable unit price/)).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Filter shopping list" }));
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "yogurt");
  expect(screen.getByText("No estimate available")).toBeTruthy();
  expect(screen.queryByText(/Estimated subtotal/)).toBeNull();
  fireEvent.changeText(screen.getByLabelText("Filter shopping list"), "milk");
  expect(screen.getByText(/Estimated total · 3,75.*€/)).toBeTruthy();
  view.rerender(<RestockScreen {...props} intents={[{ ...intent, quantity: { value: 4, unit: "piece" } }, yogurt]} prices={prices} />);
  expect(screen.getByText(/Estimated total · 5,00.*€/)).toBeTruthy();
  fireEvent.press(screen.getByLabelText("Hide shopping cost estimate"));
  expect(screen.queryByText(/Estimated total/)).toBeNull();
  expect(props.onEdit).not.toHaveBeenCalled();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onRefresh).not.toHaveBeenCalled();
});

test("Shopping can show only due unlisted suggestions or hide assistance without changing the list", () => {
  const props = baseProps();
  const due: RecurringShoppingSuggestion = {
    ...recurringSuggestion, evidence: { ...recurringSuggestion.evidence, timingStatus: "due",
      nextExpectedAt: "2026-11-28T12:00:00Z", typicalIntervalDays: 6 },
  };
  const milk = { ...due, productId: intent.productId, productName: intent.productName };
  const upcoming = { ...recurringSuggestion, productId: "product-eggs", productName: "Eggs" };
  const flagged = { ...due, productId: "tea", productName: "Tea", activeShoppingIntentIds: ["tea-request"] };
  const suggestions = [milk, due, upcoming, flagged];
  const view = render(<RestockScreen {...props} recurringSuggestions={suggestions} />);
  expect(screen.getByText("Upcoming based on purchase history")).toBeTruthy();
  fireEvent.press(screen.getByLabelText("Show due suggestions only"));
  expect(screen.getByRole("button", { name: "Show due suggestions only", selected: true })).toBeTruthy();
  expect(screen.getByLabelText("Add Yogurt from recurring suggestion")).toBeTruthy();
  expect(screen.queryByText("Upcoming based on purchase history")).toBeNull();
  expect(screen.queryByLabelText("Tea already on shopping list")).toBeNull();
  expect(screen.queryByLabelText("Whole milk already on shopping list")).toBeNull();
  expect(screen.getByText(/2026-11-28.*2026-11-29/)).toBeTruthy();
  view.rerender(<RestockScreen {...props} recurringSuggestions={[milk, upcoming, flagged]} />);
  expect(screen.getByText("No due suggestions outside your list.")).toBeTruthy();
  fireEvent.press(screen.getByLabelText("Hide shopping suggestions"));
  expect(screen.queryByText("Recurring suggestions")).toBeNull();
  expect(screen.getByLabelText("Mark Whole milk bought")).toBeTruthy();
  expect(screen.getByText("Minimums")).toBeTruthy();
  fireEvent.press(screen.getByLabelText("Show all shopping suggestions"));
  expect(screen.getByText("Upcoming based on purchase history")).toBeTruthy();
  expect(props.onAddProduct).not.toHaveBeenCalled();
  expect(props.onResolve).not.toHaveBeenCalled();
  expect(props.onRefresh).not.toHaveBeenCalled();
});
