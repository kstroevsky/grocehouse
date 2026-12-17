import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { ScrollView } from "react-native";
import type { StocktakePhotoAnalysis } from "@groceries/contracts";
import type { StocktakeSession } from "@groceries/domain";
import { StocktakeScreen } from "../stocktakeScreen";

jest.mock("expo-camera", () => {
  const React = require("react");
  const { View } = require("react-native");
  return {
    CameraView: (props: object) => React.createElement(View, props),
    useCameraPermissions: () => [
      { granted: true },
      jest.fn(async () => ({ granted: true })),
      jest.fn(async () => ({ granted: true })),
    ],
  };
});

const stocktake: StocktakeSession = {
  id: "stocktake-photo-review",
  state: "open",
  createdAt: "2026-12-13T10:00:00.000Z",
  items: [{
    id: "item-yogurt",
    lotId: "lot-yogurt",
    productId: "product-yogurt",
    displayName: "Greek yogurt",
    expectedRemaining: 3,
    unit: "piece",
    state: "unseen",
  }],
  observations: [{
    id: "front-view",
    viewType: "overview",
    contentType: "image/jpeg",
    sizeBytes: 1500,
    capturedAt: "2026-12-13T10:00:00.000Z",
    createdAt: "2026-12-13T10:00:00.000Z",
  }, {
    id: "side-view",
    viewType: "perspective",
    contentType: "image/jpeg",
    sizeBytes: 1500,
    capturedAt: "2026-12-13T10:01:00.000Z",
    createdAt: "2026-12-13T10:01:00.000Z",
  }],
};

test("an unmatched photo product can be reviewed as new stock without booking inventory", async () => {
  const foundAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...analysis.proposals[0]!, proposalId: "untracked-pear", displayName: "Pear from photo",
      stocktakeItemId: undefined, quantity: { status: "estimated", value: 3, unit: "piece" } }],
    followUps: [],
  };
  const onAddFoundItem = jest.fn(async () => true);
  const onReviewItem = jest.fn();
  const onApply = jest.fn();
  render(<StocktakeScreen
    stocktake={{ ...stocktake, items: [] }} analysis={foundAnalysis} openableLotIds={[]}
    input="" busy={false} message={null} error={null}
    onInputChange={jest.fn()} onReviewItem={onReviewItem} onApply={onApply}
    onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()}
    onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()} onTakeObservation={jest.fn()}
    onCancel={jest.fn()} onBack={jest.fn()}
    nextFoundItemId={() => "found-client-key-01"} onAddFoundItem={onAddFoundItem}
  />);

  expect(screen.queryByRole("button", { name: "Clear manual match for Pear from photo" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Review Pear from photo as a new stock item" }));
  expect(screen.getByLabelText("New stock item quantity for Pear from photo").props.value).toBe("");
  expect(screen.getByRole("button", { name: "Add Pear from photo to stocktake review" }).props.accessibilityState?.disabled).toBe(true);
  fireEvent.changeText(screen.getByLabelText("New stock item name for Pear from photo"), "Golden pear");
  fireEvent.changeText(screen.getByLabelText("New stock item quantity for Pear from photo"), "4");
  fireEvent.changeText(screen.getByLabelText("New stock item location for Pear from photo"), "Fridge");
  fireEvent.press(screen.getByRole("button", { name: "Add Pear from photo to stocktake review" }));
  await waitFor(() => expect(onAddFoundItem).toHaveBeenCalledWith({
    clientItemId: "found-client-key-01", sourceProposalId: "untracked-pear",
    displayName: "Golden pear", countedQuantity: 4, unit: "piece", location: "Fridge",
    evidenceObservationIds: ["front-view"],
  }));
  expect(onReviewItem).not.toHaveBeenCalled();
  expect(onApply).not.toHaveBeenCalled();
});

test("initial photo finding review can select a catalog product by barcode and retry without applying inventory", async () => {
  const foundAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...analysis.proposals[0]!, proposalId: "catalog-pear-photo", displayName: "Pear from photo",
      stocktakeItemId: undefined, quantity: { status: "observed", value: 2, unit: "piece" } }],
    followUps: [],
  };
  const onAddFoundItem = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const onApply = jest.fn();
  render(<StocktakeScreen
    stocktake={{ ...stocktake, items: [] }} analysis={foundAnalysis} openableLotIds={[]}
    products={[
      { id: "catalog-pear", kind: "generic", displayName: "Conference pear" },
      { id: "catalog-juice", kind: "packaged", displayName: "Pear juice", barcode: "4001234567890" },
    ]}
    input="" busy={false} message={null} error={null}
    onInputChange={jest.fn()} onReviewItem={jest.fn()} onApply={onApply}
    onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()}
    onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()} onTakeObservation={jest.fn()}
    onCancel={jest.fn()} onBack={jest.fn()}
    nextFoundItemId={() => "found-catalog-create-01"} onAddFoundItem={onAddFoundItem}
  />);

  fireEvent.press(screen.getByRole("button", { name: "Review Pear from photo as a new stock item" }));
  expect(screen.getByText(/Catalog product · Unlinked/)).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Choose catalog product for Pear from photo" }));
  fireEvent.changeText(screen.getByLabelText("Search catalog for new stock Pear from photo"), "400123");
  expect(screen.getByText("Showing 1 of 1 catalog products")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Select Pear juice for new stock Pear from photo" }));
  expect(screen.getByText(/Catalog product · Pear juice/)).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Add Pear from photo to stocktake review" }));
  await waitFor(() => expect(onAddFoundItem).toHaveBeenCalledWith({
    clientItemId: "found-catalog-create-01", sourceProposalId: "catalog-pear-photo",
    displayName: "Pear from photo", productId: "catalog-juice", countedQuantity: 2,
    unit: "piece", evidenceObservationIds: ["front-view"],
  }));
  expect(screen.getByText(/Catalog product · Pear juice/)).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Add Pear from photo to stocktake review" }));
  await waitFor(() => expect(onAddFoundItem).toHaveBeenCalledTimes(2));
  expect(onApply).not.toHaveBeenCalled();
});

test("initial photo finding review can clear a catalog selection before submission", async () => {
  const onAddFoundItem = jest.fn(async () => true);
  render(<StocktakeScreen
    stocktake={{ ...stocktake, items: [] }} analysis={{
      proposals: [{ ...analysis.proposals[0]!, proposalId: "unlinked-pear", displayName: "Pear from photo",
        stocktakeItemId: undefined, quantity: { status: "observed", value: 1, unit: "piece" } }],
      followUps: [],
    }} products={[{ id: "catalog-pear", kind: "generic", displayName: "Conference pear" }]}
    openableLotIds={[]} input="" busy={false} message={null} error={null}
    onInputChange={jest.fn()} onReviewItem={jest.fn()} onApply={jest.fn()}
    onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()}
    onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()} onTakeObservation={jest.fn()}
    onCancel={jest.fn()} onBack={jest.fn()}
    nextFoundItemId={() => "found-clear-create-01"} onAddFoundItem={onAddFoundItem}
  />);
  fireEvent.press(screen.getByRole("button", { name: "Review Pear from photo as a new stock item" }));
  fireEvent.press(screen.getByRole("button", { name: "Choose catalog product for Pear from photo" }));
  fireEvent.press(screen.getByRole("button", { name: "Select Conference pear for new stock Pear from photo" }));
  fireEvent.press(screen.getByRole("button", { name: "Clear catalog selection for Pear from photo" }));
  fireEvent.press(screen.getByRole("button", { name: "Add Pear from photo to stocktake review" }));
  await waitFor(() => expect(onAddFoundItem).toHaveBeenCalledWith({
    clientItemId: "found-clear-create-01", sourceProposalId: "unlinked-pear",
    displayName: "Pear from photo", countedQuantity: 1, unit: "piece",
    evidenceObservationIds: ["front-view"],
  }));
});

test("overlapping unmatched sightings share one reviewed addition and retain evidence from both views", async () => {
  const groupedAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...analysis.proposals[0]!, proposalId: "pear-front", displayName: "Pear front",
      stocktakeItemId: undefined, overlapGroupId: "overlap-pears-001",
      evidenceObservationIds: ["front-view"],
      quantity: { status: "observed", value: 1, unit: "piece" } },
    { ...analysis.proposals[1]!, proposalId: "pear-side", displayName: "Pear side",
      stocktakeItemId: undefined, overlapGroupId: "overlap-pears-001",
      evidenceObservationIds: ["side-view"],
      quantity: { status: "estimated", value: 2, unit: "piece" } }],
    followUps: [],
  };
  const onAddFoundItem = jest.fn(async () => true);
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake: { ...stocktake, items: [] }, analysis: groupedAnalysis, openableLotIds: [],
    input: "", busy: false, message: null, error: null,
    onInputChange: jest.fn(), onReviewItem: jest.fn(), onApply: jest.fn(),
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onCancel: jest.fn(), onBack: jest.fn(),
    nextFoundItemId: () => "found-overlap-client", onAddFoundItem,
  };
  const view = render(<StocktakeScreen {...props} />);
  expect(screen.getAllByText(/photo proposals refer to one overlapping physical group/)).toHaveLength(2);
  fireEvent.press(screen.getByRole("button", { name: "Review Pear front as a new stock item" }));
  expect(screen.getByLabelText("New stock item quantity for Pear front").props.value).toBe("1");
  fireEvent.press(screen.getByRole("button", { name: "Add Pear front to stocktake review" }));
  await waitFor(() => expect(onAddFoundItem).toHaveBeenCalledWith({
    clientItemId: "found-overlap-client", sourceProposalId: "pear-front",
    overlapGroupId: "overlap-pears-001", displayName: "Pear front",
    countedQuantity: 1, unit: "piece", evidenceObservationIds: ["front-view", "side-view"],
  }));

  view.rerender(<StocktakeScreen {...props} stocktake={{ ...props.stocktake, foundItems: [{
    id: "found-overlap-server", clientItemId: "found-overlap-client", sourceProposalId: "pear-front",
    overlapGroupId: "overlap-pears-001", displayName: "Pear front", countedQuantity: 1,
    unit: "piece", evidenceObservationIds: ["front-view", "side-view"],
  }] }} />);
  expect(screen.queryByRole("button", { name: "Review Pear side as a new stock item" })).toBeNull();
  expect(screen.getByText(/This overlapping group is already reviewed as Pear front/)).toBeTruthy();
});

test("found stock remains reviewable, removable and counted in final correction action", async () => {
  const onRemoveFoundItem = jest.fn(async () => true);
  const foundItem = {
    id: "found-server-01", clientItemId: "found-client-01", sourceProposalId: "untracked-pear",
    displayName: "Golden pear", countedQuantity: 4, unit: "piece" as const,
    evidenceObservationIds: ["front-view"],
  };
  render(<StocktakeScreen
    stocktake={{ ...stocktake, items: [], foundItems: [foundItem] }}
    analysis={{ proposals: [{ ...analysis.proposals[0]!, proposalId: "untracked-pear",
      displayName: "Pear from photo", stocktakeItemId: undefined }], followUps: [] }}
    openableLotIds={[]} input="" busy={false} message={null} error={null}
    onInputChange={jest.fn()} onReviewItem={jest.fn()} onApply={jest.fn()}
    onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()}
    onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()} onTakeObservation={jest.fn()}
    onCancel={jest.fn()} onBack={jest.fn()}
    nextFoundItemId={() => "unused-found-key"} onAddFoundItem={jest.fn(async () => true)}
    onRemoveFoundItem={onRemoveFoundItem}
  />);
  expect(screen.getByText("Found stock to add on Apply")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Apply 1 correction" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Review Pear from photo as a new stock item" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Remove found item Golden pear" }));
  await waitFor(() => expect(onRemoveFoundItem).toHaveBeenCalledWith("found-client-01"));
});

test("an unlinked reviewed found product can be renamed before Apply", async () => {
  const onRenameFoundItem = jest.fn(async () => true);
  render(<StocktakeScreen
    stocktake={{ ...stocktake, items: [], foundItems: [{
      id: "found-server-rename", clientItemId: "found-client-rename", sourceProposalId: "untracked-pear",
      displayName: "Unknown pear", countedQuantity: 4, unit: "piece", evidenceObservationIds: ["front-view"],
    }] }}
    analysis={null} openableLotIds={[]} input="" busy={false} message={null} error={null}
    onInputChange={jest.fn()} onReviewItem={jest.fn()} onApply={jest.fn()}
    onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()}
    onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()} onTakeObservation={jest.fn()}
    onCancel={jest.fn()} onBack={jest.fn()} onRenameFoundItem={onRenameFoundItem}
  />);

  fireEvent.press(screen.getByRole("button", { name: "Edit product name for Unknown pear" }));
  fireEvent.changeText(screen.getByLabelText("Revised name for Unknown pear"), " Conference pear ");
  fireEvent.press(screen.getByRole("button", { name: "Save revised name for Unknown pear" }));
  await waitFor(() => expect(onRenameFoundItem).toHaveBeenCalledWith("found-client-rename", {
    expectedDisplayName: "Unknown pear", displayName: "Conference pear",
  }));
  await waitFor(() => expect(screen.queryByLabelText("Revised name for Unknown pear")).toBeNull());
});

test("reviewed found stock can change storage location without applying inventory", async () => {
  const onRelocateFoundItem = jest.fn(async () => true);
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake: { ...stocktake, items: [], foundItems: [{
      id: "found-server-location", clientItemId: "found-client-location", sourceProposalId: "pear-photo",
      displayName: "Golden pear", countedQuantity: 4, unit: "piece", location: "Fridge",
      evidenceObservationIds: ["front-view"],
    }] },
    analysis: null, openableLotIds: [], input: "", busy: false, message: null, error: null,
    onInputChange: jest.fn(), onReviewItem: jest.fn(), onApply: jest.fn(),
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onCancel: jest.fn(), onBack: jest.fn(), onRelocateFoundItem,
  };
  const view = render(<StocktakeScreen {...props} />);

  fireEvent.press(screen.getByRole("button", { name: "Edit storage location for Golden pear" }));
  const locationInput = screen.getByLabelText("Revised storage location for Golden pear");
  expect(locationInput.props.value).toBe("Fridge");
  const save = screen.getByRole("button", { name: "Save revised location for Golden pear" });
  expect(save.props.accessibilityState?.disabled).toBe(true);
  fireEvent.changeText(locationInput, " Freezer ");
  fireEvent.press(save);
  await waitFor(() => expect(onRelocateFoundItem).toHaveBeenCalledWith("found-client-location", {
    expectedLocation: "Fridge", location: "Freezer",
  }));
  await waitFor(() => expect(screen.queryByLabelText("Revised storage location for Golden pear")).toBeNull());
  expect(props.onApply).not.toHaveBeenCalled();

  view.rerender(<StocktakeScreen {...props} stocktake={{ ...props.stocktake, foundItems: [
    { ...props.stocktake.foundItems![0]!, location: "Freezer" },
  ] }} />);
  fireEvent.press(screen.getByRole("button", { name: "Edit storage location for Golden pear" }));
  fireEvent.changeText(screen.getByLabelText("Revised storage location for Golden pear"), "  ");
  fireEvent.press(screen.getByRole("button", { name: "Save revised location for Golden pear" }));
  await waitFor(() => expect(onRelocateFoundItem).toHaveBeenLastCalledWith("found-client-location", {
    expectedLocation: "Freezer", location: null,
  }));
});

test("found-item location editor validates input, cancels and retains unsuccessful changes", async () => {
  const onRelocateFoundItem = jest.fn(async () => false);
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake: { ...stocktake, items: [], foundItems: [{
      id: "found-server-unassigned", clientItemId: "found-client-unassigned", sourceProposalId: "pear-photo",
      displayName: "Golden pear", countedQuantity: 4, unit: "piece", evidenceObservationIds: ["front-view"],
    }] },
    analysis: null, openableLotIds: [], input: "", busy: false, message: null, error: null,
    onInputChange: jest.fn(), onReviewItem: jest.fn(), onApply: jest.fn(),
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onCancel: jest.fn(), onBack: jest.fn(), onRelocateFoundItem,
  };
  const view = render(<StocktakeScreen {...props} />);
  fireEvent.press(screen.getByRole("button", { name: "Edit storage location for Golden pear" }));
  const input = screen.getByLabelText("Revised storage location for Golden pear");
  const save = screen.getByRole("button", { name: "Save revised location for Golden pear" });
  expect(input.props.value).toBe("");
  expect(save.props.accessibilityState?.disabled).toBe(true);
  fireEvent.changeText(input, "X".repeat(201));
  expect(save.props.accessibilityState?.disabled).toBe(true);
  fireEvent.changeText(input, "Pantry");
  fireEvent.press(save);
  await waitFor(() => expect(onRelocateFoundItem).toHaveBeenCalledWith("found-client-unassigned", {
    expectedLocation: null, location: "Pantry",
  }));
  expect(screen.getByLabelText("Revised storage location for Golden pear").props.value).toBe("Pantry");
  view.rerender(<StocktakeScreen {...props} busy />);
  expect(screen.getByLabelText("Revised storage location for Golden pear").props.editable).toBe(false);
  expect(screen.getByRole("button", { name: "Save revised location for Golden pear" }).props.accessibilityState?.disabled).toBe(true);
  expect(screen.getByRole("button", { name: "Cancel location edit" }).props.accessibilityState?.disabled).toBe(true);
  view.rerender(<StocktakeScreen {...props} />);
  fireEvent.press(screen.getByRole("button", { name: "Cancel location edit" }));
  expect(screen.queryByLabelText("Revised storage location for Golden pear")).toBeNull();
  expect(onRelocateFoundItem).toHaveBeenCalledTimes(1);
});

test("reviewed found stock links and changes existing catalog products before Apply", async () => {
  const onLinkFoundItem = jest.fn(async () => true);
  const onApply = jest.fn();
  const products = [
    { id: "catalog-pear", kind: "generic" as const, displayName: "Conference pear" },
    { id: "catalog-juice", kind: "packaged" as const, displayName: "Pear juice", barcode: "4001234567890" },
    { id: "catalog-apple", kind: "generic" as const, displayName: "Apple" },
  ];
  const foundItem = {
    id: "found-server-product", clientItemId: "found-client-product", sourceProposalId: "pear-photo",
    overlapGroupId: "pears-one-group", displayName: "Golden pear", countedQuantity: 4,
    unit: "piece" as const, location: "Fridge", evidenceObservationIds: ["front-view", "side-view"],
  };
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake: { ...stocktake, items: [], foundItems: [foundItem] }, analysis: null, products,
    openableLotIds: [], input: "", busy: false, message: null, error: null,
    onInputChange: jest.fn(), onReviewItem: jest.fn(), onApply,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onCancel: jest.fn(), onBack: jest.fn(), onLinkFoundItem,
  };
  const view = render(<StocktakeScreen {...props} />);
  expect(screen.getByText(/Catalog product · Unlinked/)).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Link catalog product for Golden pear" }));
  expect(screen.getByRole("button", { name: "Save catalog product for Golden pear" }).props.accessibilityState?.disabled).toBe(true);
  fireEvent.changeText(screen.getByLabelText("Search catalog products for Golden pear"), "400123");
  expect(screen.getByText("Showing 1 of 1 catalog products")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Select catalog product Pear juice for Golden pear" }));
  expect(screen.getByText("Selected product · Pear juice")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Save catalog product for Golden pear" }));
  await waitFor(() => expect(onLinkFoundItem).toHaveBeenCalledWith("found-client-product", {
    expectedProductId: null, productId: "catalog-juice",
  }));
  await waitFor(() => expect(screen.queryByLabelText("Search catalog products for Golden pear")).toBeNull());
  expect(onApply).not.toHaveBeenCalled();

  view.rerender(<StocktakeScreen {...props} stocktake={{ ...props.stocktake, foundItems: [
    { ...foundItem, productId: "catalog-juice" },
  ] }} />);
  expect(screen.getByText("Catalog product · Pear juice")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Change catalog product for Golden pear" }));
  fireEvent.changeText(screen.getByLabelText("Search catalog products for Golden pear"), "conference");
  fireEvent.press(screen.getByRole("button", { name: "Select catalog product Conference pear for Golden pear" }));
  fireEvent.press(screen.getByRole("button", { name: "Save catalog product for Golden pear" }));
  await waitFor(() => expect(onLinkFoundItem).toHaveBeenLastCalledWith("found-client-product", {
    expectedProductId: "catalog-juice", productId: "catalog-pear",
  }));
  expect(onApply).not.toHaveBeenCalled();
});

test("found stock catalog picker can clear or cancel, retain failures, and respects busy state", async () => {
  const onLinkFoundItem = jest.fn(async () => false);
  const foundItem = {
    id: "found-server-product", clientItemId: "found-client-product", sourceProposalId: "pear-photo",
    displayName: "Golden pear", productId: "catalog-pear", countedQuantity: 4,
    unit: "piece" as const, evidenceObservationIds: ["front-view"],
  };
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake: { ...stocktake, items: [], foundItems: [foundItem] },
    products: [{ id: "catalog-pear", kind: "generic", displayName: "Conference pear" }],
    analysis: null, openableLotIds: [], input: "", busy: false, message: null, error: null,
    onInputChange: jest.fn(), onReviewItem: jest.fn(), onApply: jest.fn(),
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onCancel: jest.fn(), onBack: jest.fn(), onLinkFoundItem,
  };
  const view = render(<StocktakeScreen {...props} />);
  fireEvent.press(screen.getByRole("button", { name: "Change catalog product for Golden pear" }));
  fireEvent.press(screen.getByRole("button", { name: "Clear catalog product for Golden pear" }));
  expect(screen.getByText("Selected product · Unlinked")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Save catalog product for Golden pear" }));
  await waitFor(() => expect(onLinkFoundItem).toHaveBeenCalledWith("found-client-product", {
    expectedProductId: "catalog-pear", productId: null,
  }));
  expect(screen.getByLabelText("Search catalog products for Golden pear")).toBeTruthy();
  view.rerender(<StocktakeScreen {...props} busy />);
  expect(screen.getByLabelText("Search catalog products for Golden pear").props.editable).toBe(false);
  expect(screen.getByRole("button", { name: "Select catalog product Conference pear for Golden pear" }).props.accessibilityState?.disabled).toBe(true);
  expect(screen.getByRole("button", { name: "Save catalog product for Golden pear" }).props.accessibilityState?.disabled).toBe(true);
  expect(screen.getByRole("button", { name: "Cancel catalog product edit" }).props.accessibilityState?.disabled).toBe(true);
  view.rerender(<StocktakeScreen {...props} />);
  fireEvent.press(screen.getByRole("button", { name: "Cancel catalog product edit" }));
  expect(screen.queryByLabelText("Search catalog products for Golden pear")).toBeNull();
  expect(onLinkFoundItem).toHaveBeenCalledTimes(1);
});

test("reviewed found quantity can be edited in place before applying stocktake", async () => {
  const onUpdateFoundItem = jest.fn(async () => true);
  render(<StocktakeScreen
    stocktake={{ ...stocktake, items: [], foundItems: [{
      id: "found-server-edit", clientItemId: "found-client-edit", sourceProposalId: "untracked-pear",
      displayName: "Golden pear", countedQuantity: 4, unit: "piece", evidenceObservationIds: ["front-view"],
    }] }}
    analysis={null} openableLotIds={[]} input="" busy={false} message={null} error={null}
    onInputChange={jest.fn()} onReviewItem={jest.fn()} onApply={jest.fn()}
    onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()}
    onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()} onTakeObservation={jest.fn()}
    onCancel={jest.fn()} onBack={jest.fn()} onUpdateFoundItem={onUpdateFoundItem}
  />);

  fireEvent.press(screen.getByRole("button", { name: "Edit quantity for Golden pear" }));
  fireEvent.changeText(screen.getByLabelText("Revised quantity for Golden pear"), "6");
  fireEvent.press(screen.getByRole("button", { name: "Save revised quantity for Golden pear" }));
  await waitFor(() => expect(onUpdateFoundItem).toHaveBeenCalledWith("found-client-edit", {
    expectedCountedQuantity: 4,
    countedQuantity: 6,
  }));
  await waitFor(() => expect(screen.queryByLabelText("Revised quantity for Golden pear")).toBeNull());
});

const analysis: StocktakePhotoAnalysis = {
  proposals: [{
    proposalId: "one-yogurt",
    displayName: "Greek yogurt, front view",
    stocktakeItemId: "item-yogurt",
    packageState: "unknown",
    quantity: { status: "observed", value: 1, unit: "piece" },
    confidence: 0.9,
    evidenceObservationIds: ["front-view"],
  }, {
    proposalId: "two-yogurt",
    displayName: "Greek yogurt, side view",
    stocktakeItemId: "item-yogurt",
    packageState: "unknown",
    quantity: { status: "estimated", value: 2, unit: "piece" },
    confidence: 0.65,
    evidenceObservationIds: ["side-view"],
  }, {
    proposalId: "wrong-unit",
    displayName: "Greek yogurt, net weight",
    stocktakeItemId: "item-yogurt",
    packageState: "unknown",
    quantity: { status: "observed", value: 500, unit: "g" },
    confidence: 0.93,
    evidenceObservationIds: ["side-view"],
  }],
  followUps: [],
};

test("explains why photo analysis is disabled before a stocktake photo is added", () => {
  const onAnalyzePhotos = jest.fn();
  render(<StocktakeScreen
    stocktake={{ ...stocktake, observations: [] }}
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
    onAnalyzePhotos={onAnalyzePhotos}
    onResolveBarcode={jest.fn()}
    onChooseObservation={jest.fn()}
    onTakeObservation={jest.fn()}
    onApply={jest.fn()}
    onCancel={jest.fn()}
    onBack={jest.fn()}
  />);

  expect(screen.getByText("Add a stocktake photo before using Analyze photos. You can review counts manually without photos.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Analyze photos" }));
  expect(onAnalyzePhotos).not.toHaveBeenCalled();
});

test("shows stocktake photo analysis failures as an accessible alert near the top of the screen", () => {
  const error = "Stocktake photo analysis is not configured";
  render(<StocktakeScreen
    stocktake={stocktake}
    analysis={null}
    openableLotIds={[]}
    input=""
    busy={false}
    message={null}
    error={error}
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

  const alert = screen.getByRole("alert");
  expect(alert.props.children).toBe(error);
  expect(alert.props.accessibilityLiveRegion).toBe("polite");
  expect(screen.getByRole("button", { name: "Analyze photos" })).toBeTruthy();
});

test("reviewer can compare multi-view quantities, choose one, and explicitly save the count", () => {
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const onTakeObservation = jest.fn();
  const onChooseObservation = jest.fn();
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake, analysis, openableLotIds: [], input: "", busy: false,
    message: null, error: null, onInputChange, onReviewItem,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation,
    onTakeObservation, onApply: jest.fn(), onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);

  expect(screen.getByTestId("stocktake-scroll").props.keyboardShouldPersistTaps).toBe("handled");
  expect(screen.getByTestId("stocktake-scroll").props.keyboardDismissMode).toBe("on-drag");
  expect(screen.getByLabelText("Actual remaining quantity for Greek yogurt").props.autoFocus).toBeFalsy();
  expect(screen.getByText("Photo 1 · Overview")).toBeTruthy();
  expect(screen.getByText("Photo 2 · Perspective")).toBeTruthy();
  const firstPhoto = screen.getByLabelText("Stocktake photo 1, Overview view");
  const secondPhoto = screen.getByLabelText("Stocktake photo 2, Perspective view");
  expect(firstPhoto.props.source.uri).toContain("/stocktakes/stocktake-photo-review/observations/front-view/media");
  expect(secondPhoto.props.source.uri).toContain("/stocktakes/stocktake-photo-review/observations/side-view/media");
  expect(firstPhoto.props.source.headers).toEqual(expect.any(Object));
  fireEvent.press(screen.getByRole("button", { name: "View photo 2 full size" }));
  const expandedPhoto = screen.getByLabelText("Full-size stocktake photo 2, Perspective view");
  expect(expandedPhoto.props.source.uri).toBe(secondPhoto.props.source.uri);
  expect(expandedPhoto.props.source.headers).toEqual(secondPhoto.props.source.headers);
  fireEvent.press(screen.getByRole("button", { name: "Close photo preview" }));
  expect(screen.queryByLabelText("Full-size stocktake photo 2, Perspective view")).toBeNull();
  expect(screen.getByText("Evidence · 1 Overview")).toBeTruthy();
  expect(screen.getAllByText("Evidence · 2 Perspective")).toHaveLength(2);
  fireEvent.press(screen.getByRole("button", { name: "View photo 1 evidence for Greek yogurt, front view" }));
  expect(screen.getByLabelText("Full-size stocktake photo 1, Overview view").props.source.uri).toBe(firstPhoto.props.source.uri);
  fireEvent.press(screen.getByRole("button", { name: "Close photo preview" }));
  fireEvent.press(screen.getByRole("button", { name: "View photo 2 evidence for Greek yogurt, side view" }));
  expect(screen.getByLabelText("Full-size stocktake photo 2, Perspective view").props.source.uri).toBe(secondPhoto.props.source.uri);
  fireEvent.press(screen.getByRole("button", { name: "Close photo preview" }));
  expect(onInputChange).not.toHaveBeenCalled();
  expect(onReviewItem).not.toHaveBeenCalled();
  expect(screen.getByText("Multiple photo quantities disagree for Greek yogurt. Review them or capture another view before using a photo count.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Take another perspective photo" }));
  fireEvent.press(screen.getByRole("button", { name: "Choose another perspective photo" }));
  expect(onTakeObservation).toHaveBeenCalledWith("perspective", true);
  expect(onChooseObservation).toHaveBeenCalledWith("perspective", true);
  expect(onReviewItem).not.toHaveBeenCalled();
  expect(screen.getByText("Compare 2 photo count options for Greek yogurt")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "View photo 2 for 2× option" }));
  expect(screen.getByLabelText("Full-size stocktake photo 2, Perspective view").props.source.uri).toBe(secondPhoto.props.source.uri);
  fireEvent.press(screen.getByRole("button", { name: "Close photo preview" }));
  expect(onInputChange).not.toHaveBeenCalled();
  const one = screen.getByRole("button", { name: "Review 1× observed count from photos" });
  const two = screen.getByRole("button", { name: "Review 2× estimated count from photos" });
  expect(screen.queryByRole("button", { name: /Review 500/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Use .* count$/ })).toBeNull();
  fireEvent.press(two);
  expect(onInputChange).toHaveBeenLastCalledWith("2");
  expect(onReviewItem).not.toHaveBeenCalled();

  view.rerender(<StocktakeScreen {...props} input="2" />);
  fireEvent.press(screen.getByRole("button", { name: "Save count" }));
  expect(onReviewItem).toHaveBeenCalledWith(stocktake.items[0], "count");
  view.rerender(<StocktakeScreen {...props} busy />);
  expect(screen.getByRole("button", { name: "Review 1× observed count from photos" }).props.accessibilityState?.disabled).toBe(true);
  expect(screen.getByRole("button", { name: "Take another perspective photo" }).props.accessibilityState?.disabled).toBe(true);
  expect(screen.getByRole("button", { name: "Choose another perspective photo" }).props.accessibilityState?.disabled).toBe(true);
  fireEvent.press(one);
  expect(onInputChange).toHaveBeenCalledTimes(1);
});

test("groups conflicting quantities by value and unique retained photos without auto-saving stock", () => {
  const scrollTo = jest.spyOn(ScrollView.prototype, "scrollTo").mockImplementation(() => {});
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const conflictingAnalysis: StocktakePhotoAnalysis = {
    ...analysis,
    proposals: [
      analysis.proposals[0]!,
      analysis.proposals[1]!,
      { ...analysis.proposals[0]!, proposalId: "same-photo-estimate", quantity: { status: "estimated", value: 1, unit: "piece" } },
      { ...analysis.proposals[0]!, proposalId: "missing-photo-observed", evidenceObservationIds: ["missing-photo"] },
      { ...analysis.proposals[1]!, proposalId: "unavailable-count", quantity: { status: "estimated", value: 7, unit: "piece" }, evidenceObservationIds: ["missing-photo"] },
      analysis.proposals[2]!,
    ],
  };
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake, analysis: conflictingAnalysis, openableLotIds: [], input: "", busy: false,
    message: null, error: null, onInputChange, onReviewItem,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onApply: jest.fn(), onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);
  fireEvent(screen.getByTestId("stocktake-current-item-card"), "layout", {
    nativeEvent: { layout: { y: 1234 } },
  });

  expect(screen.getByText("Compare 3 photo count options for Greek yogurt")).toBeTruthy();
  expect(screen.getByText("3 proposals · 2 observed, 1 estimated · 1 retained source photo")).toBeTruthy();
  expect(screen.getByText("1 proposal · 0 observed, 1 estimated · 1 retained source photo")).toBeTruthy();
  expect(screen.getByText("1 proposal · 0 observed, 1 estimated · 0 retained source photos")).toBeTruthy();
  expect(screen.getByText("Photo evidence unavailable. Check the original proposal before using this quantity.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "View photo 1 for 7× option" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Review 500× photo option/ })).toBeNull();
  expect(onInputChange).not.toHaveBeenCalled();
  expect(onReviewItem).not.toHaveBeenCalled();

  const choose = screen.getByRole("button", { name: "Review 2× photo option" });
  fireEvent.press(choose);
  expect(onInputChange).toHaveBeenCalledWith("2");
  expect(scrollTo).toHaveBeenCalledWith({ y: 1162, animated: true });
  expect(onReviewItem).not.toHaveBeenCalled();
  view.rerender(<StocktakeScreen {...props} busy />);
  expect(screen.getByRole("button", { name: "Review 2× photo option" }).props.accessibilityState?.disabled).toBe(true);
  scrollTo.mockRestore();
});

test("groups agreeing quantities across views into one optional count without modifying stock", () => {
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const agreeingAnalysis: StocktakePhotoAnalysis = {
    ...analysis,
    proposals: [
      analysis.proposals[0]!,
      { ...analysis.proposals[1]!, quantity: { status: "estimated", value: 1, unit: "piece" } },
      analysis.proposals[2]!,
    ],
  };
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake, analysis: agreeingAnalysis, openableLotIds: [], input: "", busy: false,
    message: null, error: null, onInputChange, onReviewItem,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(),
    onTakeObservation: jest.fn(), onApply: jest.fn(), onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);

  expect(screen.getByText("Photo quantities agree for Greek yogurt")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Take another perspective photo" })).toBeNull();
  expect(screen.getByText(/2 proposals report 1×/).props.children).toBeTruthy();
  expect(screen.getByText(/2 source photos/)).toBeTruthy();
  expect(screen.getByText("Quantity · 1× · observed")).toBeTruthy();
  expect(screen.getByText("Quantity · 1× · estimated")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Review 1× .* count from photos/ })).toBeNull();
  const useCount = screen.getByRole("button", { name: "Use agreeing 1× photo count" });
  expect(onInputChange).not.toHaveBeenCalled();
  expect(onReviewItem).not.toHaveBeenCalled();
  fireEvent.press(useCount);
  expect(onInputChange).toHaveBeenCalledWith("1");
  expect(onReviewItem).not.toHaveBeenCalled();

  view.rerender(<StocktakeScreen {...props} input="1" busy />);
  expect(screen.getByRole("button", { name: "Use agreeing 1× photo count" }).props.accessibilityState?.disabled).toBe(true);
  view.rerender(<StocktakeScreen {...props} input="1" />);
  fireEvent.press(screen.getByRole("button", { name: "Save count" }));
  expect(onReviewItem).toHaveBeenCalledWith(stocktake.items[0], "count");
});

test.each([
  ["one shared photo", ["front-view"]],
  ["overlapping photo sets", ["front-view", "side-view"]],
  ["unavailable photo references", ["missing-view"]],
])("requires independent retained views before treating equal quantities as agreement (%s)", (_case, evidenceIds) => {
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const onTakeObservation = jest.fn();
  const samePhotoAnalysis: StocktakePhotoAnalysis = {
    ...analysis,
    proposals: [
      analysis.proposals[0]!,
      {
        ...analysis.proposals[1]!,
        quantity: { status: "estimated", value: 1, unit: "piece" },
        evidenceObservationIds: evidenceIds,
      },
    ],
  };
  render(<StocktakeScreen
    stocktake={stocktake} analysis={samePhotoAnalysis} openableLotIds={[]} input="" busy={false}
    message={null} error={null} onInputChange={onInputChange} onReviewItem={onReviewItem}
    onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()}
    onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()} onTakeObservation={onTakeObservation}
    onApply={jest.fn()} onCancel={jest.fn()} onBack={jest.fn()}
  />);

  expect(screen.queryByText("Photo quantities agree for Greek yogurt")).toBeNull();
  expect(screen.getByText(
    "Photo proposals for Greek yogurt report the same quantity, but do not have independent retained photo evidence. Review them or capture another view before using a photo count.",
  )).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Take another perspective photo" }));
  expect(onTakeObservation).toHaveBeenCalledWith("perspective", true);
  expect(onReviewItem).not.toHaveBeenCalled();
  const reviewFirst = screen.getByRole("button", { name: "Review 1× observed count from Greek yogurt, front view" });
  const reviewSecond = screen.getByRole("button", { name: "Review 1× estimated count from Greek yogurt, side view" });
  expect(reviewFirst).toBeTruthy();
  fireEvent.press(reviewSecond);
  expect(onInputChange).toHaveBeenCalledWith("1");
  expect(onReviewItem).not.toHaveBeenCalled();
});

test("opens the exact label evidence photo and omits unavailable image links", () => {
  const withLabel: StocktakeSession = {
    ...stocktake,
    observations: [...(stocktake.observations ?? []), {
      id: "label-view", viewType: "label", contentType: "image/jpeg", sizeBytes: 1200,
      createdAt: "2026-12-13T10:02:00.000Z",
    }],
  };
  const withFacts: StocktakePhotoAnalysis = {
    proposals: [{
      ...analysis.proposals[0]!,
      evidenceObservationIds: ["front-view", "unavailable-view"],
      labelFacts: [{ fieldName: "ingredients", value: "Milk and cultures", confidence: 0.9, evidenceObservationId: "label-view" },
        { fieldName: "variant", value: "Unknown", confidence: 0.3, evidenceObservationId: "unavailable-view" }],
    }],
    followUps: [],
  };
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  render(<StocktakeScreen
    stocktake={withLabel} analysis={withFacts} openableLotIds={[]} input="" busy={false}
    message={null} error={null} onInputChange={onInputChange} onReviewItem={onReviewItem}
    onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()}
    onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()} onTakeObservation={jest.fn()}
    onApply={jest.fn()} onCancel={jest.fn()} onBack={jest.fn()}
  />);

  expect(screen.getByText("Label · ingredients · Milk and cultures · 90%")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /unavailable-view|variant label evidence/ })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "View photo 3 for ingredients label evidence" }));
  expect(screen.getByLabelText("Full-size stocktake photo 3, Label view").props.source.uri)
    .toContain("/stocktakes/stocktake-photo-review/observations/label-view/media");
  fireEvent.press(screen.getByRole("button", { name: "Close photo preview" }));
  expect(onInputChange).not.toHaveBeenCalled();
  expect(onReviewItem).not.toHaveBeenCalled();
});

test("manually matches an unmatched photo proposal to an existing lot before offering its count", () => {
  const oats = {
    id: "item-oats", lotId: "lot-oats", productId: "product-oats", displayName: "Oats",
    expectedRemaining: 4, unit: "piece" as const, state: "unseen" as const,
    location: "Fridge",
  };
  const withOats = { ...stocktake, items: [...stocktake.items, oats] };
  const unmatchedAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...analysis.proposals[0]!, proposalId: "oats-unmatched", displayName: "Oats from photo",
      stocktakeItemId: undefined, quantity: { status: "observed", value: 2, unit: "piece" } }],
    followUps: [],
  };
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const onApply = jest.fn();
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake: withOats, analysis: unmatchedAnalysis, openableLotIds: [], input: "", busy: false,
    message: null, error: null, onInputChange, onReviewItem, onApply,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);

  expect(screen.getByText("No stocktake lot match")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Review 2× observed count/ })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Match Oats from photo to an existing lot" }));
  expect(screen.getByText(/This temporary photo-review match resets after new analysis/)).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Search lots to match Oats from photo"), "fridge");
  expect(screen.getByText("Showing 1 of 1 matching lots")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Match Oats from photo to Oats, lot lot-oats" }));

  expect(screen.getByText("Manually matched lot · Oats")).toBeTruthy();
  expect(screen.getByText("Expected · 4×")).toBeTruthy();
  expect(onInputChange).toHaveBeenLastCalledWith("");
  expect(onReviewItem).not.toHaveBeenCalled();
  expect(onApply).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Use 2× count" }));
  expect(onInputChange).toHaveBeenLastCalledWith("2");
  expect(onReviewItem).not.toHaveBeenCalled();
  view.rerender(<StocktakeScreen {...props} input="2" />);
  fireEvent.press(screen.getByRole("button", { name: "Save count" }));
  expect(onReviewItem).toHaveBeenCalledWith(oats, "count");
  expect(onApply).not.toHaveBeenCalled();
});

test("manual photo matching does not offer a count from an incompatible unit", () => {
  const unmatchedAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...analysis.proposals[0]!, stocktakeItemId: undefined,
      quantity: { status: "observed", value: 500, unit: "g" } }],
    followUps: [],
  };
  const onReviewItem = jest.fn();
  render(<StocktakeScreen
    stocktake={stocktake} analysis={unmatchedAnalysis} openableLotIds={[]} input="" busy={false}
    message={null} error={null} onInputChange={jest.fn()} onReviewItem={onReviewItem}
    onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()}
    onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()} onTakeObservation={jest.fn()}
    onApply={jest.fn()} onCancel={jest.fn()} onBack={jest.fn()}
  />);

  fireEvent.press(screen.getByRole("button", { name: "Match Greek yogurt, front view to an existing lot" }));
  fireEvent.press(screen.getByRole("button", { name: "Match Greek yogurt, front view to Greek yogurt, lot lot-yogurt" }));
  expect(screen.getByText("Manually matched lot · Greek yogurt")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Use 500g count/ })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Clear manual match for Greek yogurt, front view" }));
  expect(screen.getByText("No stocktake lot match")).toBeTruthy();
  expect(onReviewItem).not.toHaveBeenCalled();
});

test("manual photo matches stay scoped to their original stocktake session", () => {
  const unmatchedAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...analysis.proposals[0]!, stocktakeItemId: undefined }], followUps: [],
  };
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake, analysis: unmatchedAnalysis, openableLotIds: [], input: "", busy: false,
    message: null, error: null, onInputChange: jest.fn(), onReviewItem: jest.fn(),
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onApply: jest.fn(), onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);
  fireEvent.press(screen.getByRole("button", { name: "Match Greek yogurt, front view to an existing lot" }));
  fireEvent.press(screen.getByRole("button", { name: "Match Greek yogurt, front view to Greek yogurt, lot lot-yogurt" }));
  expect(screen.getByText("Manually matched lot · Greek yogurt")).toBeTruthy();

  view.rerender(<StocktakeScreen {...props} stocktake={{ ...stocktake, id: "another-stocktake" }} />);
  expect(screen.getByText("No stocktake lot match")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Use 1× count/ })).toBeNull();
});

test("reviewer can override and restore a photo analyzer's proposed lot match", () => {
  const oats = {
    id: "item-oats", lotId: "lot-oats", productId: "product-oats", displayName: "Oats",
    expectedRemaining: 3, unit: "piece" as const, state: "unseen" as const,
  };
  const onReviewItem = jest.fn();
  render(<StocktakeScreen
    stocktake={{ ...stocktake, items: [...stocktake.items, oats] }}
    analysis={{ proposals: [analysis.proposals[0]!], followUps: [] }}
    openableLotIds={[]} input="" busy={false} message={null} error={null}
    onInputChange={jest.fn()} onReviewItem={onReviewItem} onMarkOpened={jest.fn()}
    onOpenProductDetail={jest.fn()} onAnalyzePhotos={jest.fn()} onResolveBarcode={jest.fn()}
    onChooseObservation={jest.fn()} onTakeObservation={jest.fn()}
    onApply={jest.fn()} onCancel={jest.fn()} onBack={jest.fn()}
  />);

  expect(screen.getByText("Matched lot · Greek yogurt")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Change matched lot for Greek yogurt, front view" }));
  fireEvent.press(screen.getByRole("button", { name: "Match Greek yogurt, front view to Oats, lot lot-oats" }));
  expect(screen.getByText("Manually matched lot · Oats")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Use 1× count" })).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Clear manual match for Greek yogurt, front view" }));
  expect(screen.getByText("Matched lot · Greek yogurt")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Use 1× count" })).toBeNull();
  expect(onReviewItem).not.toHaveBeenCalled();
});

test("a new photo analysis clears manual matches even if it reuses proposal IDs", () => {
  const unmatchedAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...analysis.proposals[0]!, stocktakeItemId: undefined }], followUps: [],
  };
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake, analysis: unmatchedAnalysis, openableLotIds: [], input: "", busy: false,
    message: null, error: null, onInputChange: jest.fn(), onReviewItem: jest.fn(),
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onApply: jest.fn(), onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);
  fireEvent.press(screen.getByRole("button", { name: "Match Greek yogurt, front view to an existing lot" }));
  fireEvent.press(screen.getByRole("button", { name: "Match Greek yogurt, front view to Greek yogurt, lot lot-yogurt" }));
  expect(screen.getByText("Manually matched lot · Greek yogurt")).toBeTruthy();

  const newAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...unmatchedAnalysis.proposals[0]!, displayName: "Unrecognized package" }], followUps: [],
  };
  view.rerender(<StocktakeScreen {...props} analysis={newAnalysis} />);
  expect(screen.getByText("No stocktake lot match")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Use 1× count/ })).toBeNull();
});

test("focuses a different unchecked lot from its photo proposal before recording any count", () => {
  const oats = {
    id: "item-oats", lotId: "lot-oats", productId: "product-oats", displayName: "Oats",
    expectedRemaining: 4, unit: "piece" as const, state: "unseen" as const,
  };
  const withOats: StocktakeSession = { ...stocktake, items: [...stocktake.items, oats] };
  const withOatsAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...analysis.proposals[0]!, proposalId: "oats", displayName: "Oats on shelf",
      stocktakeItemId: oats.id, quantity: { status: "observed", value: 2, unit: "piece" } }],
    followUps: [],
  };
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake: withOats, analysis: withOatsAnalysis, openableLotIds: [], input: "", busy: false,
    message: null, error: null, onInputChange, onReviewItem, onMarkOpened: jest.fn(),
    onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(), onResolveBarcode: jest.fn(),
    onChooseObservation: jest.fn(), onTakeObservation: jest.fn(), onApply: jest.fn(),
    onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);

  expect(screen.getByText("Greek yogurt")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Review matched lot · Oats" }));
  expect(screen.getByText("Oats")).toBeTruthy();
  expect(screen.getByLabelText("Actual remaining quantity for Oats").props.autoFocus).toBeFalsy();
  expect(screen.getByText("Expected · 4×")).toBeTruthy();
  expect(onInputChange).toHaveBeenLastCalledWith("");
  expect(onReviewItem).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Review matched lot · Oats" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Use 2× count" }));
  expect(onInputChange).toHaveBeenLastCalledWith("2");
  expect(onReviewItem).not.toHaveBeenCalled();
  view.rerender(<StocktakeScreen {...props} input="2" />);
  fireEvent.press(screen.getByRole("button", { name: "Save count" }));
  expect(onReviewItem).toHaveBeenCalledWith(oats, "count");
});

test("prepares a matched photo count in another lot without reviewing or applying it", () => {
  const oats = {
    id: "item-oats", lotId: "lot-oats", productId: "product-oats", displayName: "Oats",
    expectedRemaining: 4, unit: "piece" as const, state: "unseen" as const,
  };
  const stocktakeWithOats: StocktakeSession = { ...stocktake, items: [...stocktake.items, oats] };
  const photoAnalysis: StocktakePhotoAnalysis = {
    proposals: [
      { ...analysis.proposals[0]!, proposalId: "oats", displayName: "Oats on shelf",
        stocktakeItemId: oats.id, quantity: { status: "estimated", value: 2, unit: "piece" } },
      { ...analysis.proposals[2]!, proposalId: "oats-weight", displayName: "Oats net weight",
        stocktakeItemId: oats.id },
    ],
    followUps: [],
  };
  const onInputChange = jest.fn();
  const onReviewItem = jest.fn();
  const onApply = jest.fn();
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake: stocktakeWithOats, analysis: photoAnalysis, openableLotIds: [], input: "8",
    busy: false, message: null, error: null, onInputChange, onReviewItem,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(), onTakeObservation: jest.fn(),
    onApply, onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);

  expect(screen.queryByRole("button", { name: /Review 500g observed count for Oats/ })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "Review 2× estimated count for Oats" }));
  expect(screen.getByLabelText("Actual remaining quantity for Oats").props.value).toBe("8");
  expect(onInputChange).toHaveBeenCalledWith("2");
  expect(onReviewItem).not.toHaveBeenCalled();
  expect(onApply).not.toHaveBeenCalled();

  view.rerender(<StocktakeScreen {...props} input="2" />);
  expect(screen.getByLabelText("Actual remaining quantity for Oats").props.value).toBe("2");
  fireEvent.press(screen.getByRole("button", { name: "Save count" }));
  expect(onReviewItem).toHaveBeenCalledWith(oats, "count");
  expect(onApply).not.toHaveBeenCalled();
});

test("opens a previously skipped matched lot for explicit revision", () => {
  const skipped = {
    id: "item-oats", lotId: "lot-oats", productId: "product-oats", displayName: "Oats",
    expectedRemaining: 4, unit: "piece" as const, state: "skipped" as const,
  };
  const withSkipped: StocktakeSession = { ...stocktake, items: [...stocktake.items, skipped] };
  const withSkippedAnalysis: StocktakePhotoAnalysis = {
    proposals: [{ ...analysis.proposals[0]!, proposalId: "oats", displayName: "Oats on shelf",
      stocktakeItemId: skipped.id, quantity: { status: "observed", value: 1, unit: "piece" } }],
    followUps: [],
  };
  const onReviewItem = jest.fn();
  render(<StocktakeScreen
    stocktake={withSkipped} analysis={withSkippedAnalysis} openableLotIds={[]} input=""
    busy={false} message={null} error={null} onInputChange={jest.fn()}
    onReviewItem={onReviewItem} onMarkOpened={jest.fn()} onOpenProductDetail={jest.fn()}
    onAnalyzePhotos={jest.fn()} onResolveBarcode={jest.fn()} onChooseObservation={jest.fn()}
    onTakeObservation={jest.fn()} onApply={jest.fn()} onCancel={jest.fn()} onBack={jest.fn()}
  />);

  fireEvent.press(screen.getByRole("button", { name: "Review 1× observed count for Oats" }));
  expect(screen.getByText("Revise reviewed item")).toBeTruthy();
  expect(screen.getByText("Previous review · Skipped (quantity unchanged)")).toBeTruthy();
  expect(screen.getByLabelText("Actual remaining quantity for Oats").props.value).toBe("1");
  expect(onReviewItem).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Save revised count" }));
  expect(onReviewItem).toHaveBeenCalledWith(skipped, "count", 1);
});

test("package follow-up retains both conflicting proposals and requests fresh analysis after capture", () => {
  const onTakeObservation = jest.fn();
  const onChooseObservation = jest.fn();
  const withPackageView: StocktakeSession = {
    ...stocktake,
    observations: [...(stocktake.observations ?? []), {
      id: "package-view",
      viewType: "package",
      contentType: "image/jpeg",
      sizeBytes: 1200,
      createdAt: "2026-12-13T10:02:00.000Z",
    }],
  };
  const withFollowUp: StocktakePhotoAnalysis = {
    ...analysis,
    followUps: [{
      requestId: "package-follow-up",
      viewType: "package",
      prompt: "Capture a close-up of the package.",
      relatedProposalIds: ["one-yogurt", "two-yogurt"],
    }],
  };
  render(<StocktakeScreen
    stocktake={withPackageView}
    analysis={withFollowUp}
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
    onChooseObservation={onChooseObservation}
    onTakeObservation={onTakeObservation}
    onApply={jest.fn()}
    onCancel={jest.fn()}
    onBack={jest.fn()}
  />);

  expect(screen.getByText("Photo 3 · Package")).toBeTruthy();
  expect(screen.getByLabelText("Stocktake photo 3, Package view")).toBeTruthy();
  expect(screen.getByText("Evidence · 1 Overview")).toBeTruthy();
  expect(screen.getAllByText("Evidence · 2 Perspective")).toHaveLength(2);
  expect(screen.getByText("Capture a close-up of the package.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Take Package photo" }));
  fireEvent.press(screen.getByRole("button", { name: "Choose Package photo" }));
  expect(onTakeObservation).toHaveBeenCalledWith("package", true);
  expect(onChooseObservation).toHaveBeenCalledWith("package", true);
});
