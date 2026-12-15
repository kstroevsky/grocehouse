import { fireEvent, render, screen } from "@testing-library/react-native";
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
  const props: Parameters<typeof StocktakeScreen>[0] = {
    stocktake, analysis, openableLotIds: [], input: "", busy: false,
    message: null, error: null, onInputChange, onReviewItem,
    onMarkOpened: jest.fn(), onOpenProductDetail: jest.fn(), onAnalyzePhotos: jest.fn(),
    onResolveBarcode: jest.fn(), onChooseObservation: jest.fn(),
    onTakeObservation: jest.fn(), onApply: jest.fn(), onCancel: jest.fn(), onBack: jest.fn(),
  };
  const view = render(<StocktakeScreen {...props} />);

  expect(screen.getByTestId("stocktake-scroll").props.keyboardShouldPersistTaps).toBe("handled");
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
  fireEvent.press(one);
  expect(onInputChange).toHaveBeenCalledTimes(1);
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

  fireEvent.press(screen.getByRole("button", { name: "Review matched lot · Oats" }));
  expect(screen.getByText("Revise reviewed item")).toBeTruthy();
  expect(screen.getByText("Previous review · Skipped (quantity unchanged)")).toBeTruthy();
  expect(onReviewItem).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Use 1× count" }));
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
