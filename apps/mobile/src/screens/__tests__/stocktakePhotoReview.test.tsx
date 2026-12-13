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

  expect(screen.getByText("Photo 1 · Overview")).toBeTruthy();
  expect(screen.getByText("Photo 2 · Perspective")).toBeTruthy();
  expect(screen.getByText("Evidence · 1 Overview")).toBeTruthy();
  expect(screen.getAllByText("Evidence · 2 Perspective")).toHaveLength(2);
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
