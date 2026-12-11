import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { eur, type ReceiptLineCandidate } from "@groceries/domain";
import { useCameraPermissions } from "expo-camera";
import { BackHandler } from "react-native";
import type { ExternalProductCandidate, ProductOption, RecoveryPhoto } from "../../../api";
import { ProductIdentitySection, RecoveryEvidenceSection } from "../receiptReviewPresentation";

jest.mock("expo-camera", () => {
  const React = require("react");
  const { View } = require("react-native");
  return {
    CameraView: (props: object) => React.createElement(View, { ...props, testID: "barcode-camera" }),
    useCameraPermissions: jest.fn(),
  };
});

const line: ReceiptLineCandidate = {
  id: "line-milk",
  sequence: 1,
  rawText: "Whole milk",
  role: "stock",
  paidAmount: eur(199),
  acquisitionQuantity: { value: 1, unit: "piece" },
  priceBasis: { kind: "line", paid: eur(199) },
};

function permission(granted: boolean) {
  return {
    granted,
    status: granted ? "granted" : "denied",
    canAskAgain: !granted,
    expires: "never",
  } as never;
}

function renderIdentitySection(
  onBarcodeLookup = jest.fn(async () => {}),
  identityLine: ReceiptLineCandidate = line,
  products: ProductOption[] = [],
) {
  render(
    <ProductIdentitySection
      lines={[identityLine]}
      products={products}
      matchingLineId={identityLine.id}
      search=""
      disabled={false}
      onSearch={jest.fn()}
      onToggleMatch={jest.fn()}
      onCreate={jest.fn()}
      onCreateGeneric={jest.fn()}
      onMatch={jest.fn()}
      onReject={jest.fn()}
      onBarcodeLookup={onBarcodeLookup}
      onSearchExternal={jest.fn(async () => [])}
      onChooseExternal={jest.fn()}
      onOpenProductDetail={jest.fn()}
    />,
  );
  return onBarcodeLookup;
}

function recoveryPhoto(): RecoveryPhoto {
  return {
    id: "photo-milk",
    clientPhotoId: "client-photo-milk",
    originalName: "milk.jpg",
    contentType: "image/jpeg",
    sizeBytes: 2048,
    sha256: "sha-milk",
    createdByMemberId: "member-a",
    createdAt: "2026-11-24T08:00:00.000Z",
    detection: { state: "completed" },
    candidates: [{
      id: "candidate-milk",
      clientCandidateId: "client-candidate-milk",
      provider: "test-vision",
      label: "Whole milk",
      productId: "product-milk",
      state: "proposed",
      createdAt: "2026-11-24T08:00:00.000Z",
      suggestedLineId: line.id,
      suggestedLineScore: 0.98,
      assignments: [],
    }],
  };
}

const recoveryProducts: ProductOption[] = [
  { id: "product-milk", kind: "packaged", displayName: "Whole milk" },
  { id: "product-oat", kind: "packaged", displayName: "Oat milk" },
];

afterEach(() => {
  jest.restoreAllMocks();
});

test("barcode scanner reports denied camera permission without mounting a preview", async () => {
  const requestPermission = jest.fn(async () => permission(false));
  jest.mocked(useCameraPermissions).mockReturnValue([
    permission(false),
    requestPermission,
    jest.fn(async () => permission(false)),
  ]);
  renderIdentitySection();

  fireEvent.press(screen.getByRole("button", { name: "Scan barcode for Whole milk" }));

  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/Camera permission is required/));
  expect(requestPermission).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("barcode-camera")).toBeNull();
});

test("barcode scanner mounts after permission and closes through its control and hardware back", async () => {
  jest.mocked(useCameraPermissions).mockReturnValue([
    permission(true),
    jest.fn(async () => permission(true)),
    jest.fn(async () => permission(true)),
  ]);
  let hardwareBackHandler: Parameters<typeof BackHandler.addEventListener>[1] | null = null;
  jest.spyOn(BackHandler, "addEventListener").mockImplementation((eventName, handler) => {
    if (eventName === "hardwareBackPress") hardwareBackHandler = handler;
    return {
      remove: jest.fn(() => {
        if (hardwareBackHandler === handler) hardwareBackHandler = null;
      }),
    };
  });
  renderIdentitySection();

  fireEvent.press(screen.getByRole("button", { name: "Scan barcode for Whole milk" }));
  await waitFor(() => expect(screen.getByTestId("barcode-camera")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Close scanner" }));
  expect(screen.queryByTestId("barcode-camera")).toBeNull();

  fireEvent.press(screen.getByRole("button", { name: "Scan barcode for Whole milk" }));
  await waitFor(() => expect(hardwareBackHandler).not.toBeNull());
  let handled = false;
  act(() => {
    handled = hardwareBackHandler?.() === true;
  });
  expect(handled).toBe(true);
  expect(screen.queryByTestId("barcode-camera")).toBeNull();
});

test("barcode scanner dismisses after one scan and forwards UPC-E provenance", async () => {
  jest.mocked(useCameraPermissions).mockReturnValue([
    permission(true),
    jest.fn(async () => permission(true)),
    jest.fn(async () => permission(true)),
  ]);
  const onBarcodeLookup = renderIdentitySection();

  fireEvent.press(screen.getByRole("button", { name: "Scan barcode for Whole milk" }));
  const camera = await screen.findByTestId("barcode-camera");
  fireEvent(camera, "barcodeScanned", { data: " 01234565 ", type: "upc_e" });

  expect(screen.queryByTestId("barcode-camera")).toBeNull();
  expect(onBarcodeLookup).toHaveBeenCalledWith(line, "01234565", "upc_e");
});

test("resolved product picker keeps manual rematching but hides unresolved-only lookup controls", () => {
  jest.mocked(useCameraPermissions).mockReturnValue([
    permission(true),
    jest.fn(async () => permission(true)),
    jest.fn(async () => permission(true)),
  ]);
  const resolvedLine = { ...line, productId: "product-milk" };
  renderIdentitySection(
    jest.fn(async () => {}),
    resolvedLine,
    [
      { id: "product-milk", kind: "packaged", displayName: "Whole milk" },
      { id: "product-oat", kind: "packaged", displayName: "Oat milk" },
    ],
  );

  expect(screen.getByRole("button", { name: "Use Oat milk" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Scan barcode for Whole milk" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Look up exact barcode for Whole milk" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Search Open Food Facts" })).toBeNull();
});

test("recovery assignment exposes labelled touch targets and blocks choices while busy", async () => {
  const photo = recoveryPhoto();
  const onAssign = jest.fn(async () => true);
  const commonProps = {
    draftId: "draft-rendered",
    photos: [photo],
    pendingUpload: null,
    lines: [line],
    unresolvedLines: [line],
    products: recoveryProducts,
    onChoosePhoto: jest.fn(),
    onTakePhoto: jest.fn(),
    onRetryUpload: jest.fn(async () => true),
    onRefresh: jest.fn(async () => true),
    onRetryDetection: jest.fn(async () => true),
    onSearchExternal: jest.fn(async () => []),
    onImportExternalProduct: jest.fn(async () => null),
    onAssign,
    onClearAssignment: jest.fn(),
    onReject: jest.fn(async () => true),
  };
  const view = render(<RecoveryEvidenceSection {...commonProps} disabled={false} />);

  fireEvent.press(screen.getByRole("button", { name: "Assign detection" }));

  const lineChoice = screen.getByRole("button", { name: "Assign detection to receipt line Whole milk" });
  const detectedProduct = screen.getByRole("button", { name: "Select detected product Whole milk" });
  const productSearch = screen.getByLabelText("Search products for recovery assignment");
  expect(lineChoice).toHaveStyle({ minHeight: 48 });
  expect(detectedProduct).toHaveStyle({ minHeight: 48 });
  expect(productSearch).toHaveStyle({ minHeight: 48 });
  expect(lineChoice.props.accessibilityState).toEqual({ disabled: false, selected: true });
  expect(detectedProduct.props.accessibilityState).toEqual({ disabled: false, selected: true });

  fireEvent.changeText(productSearch, "Oat");
  fireEvent.press(screen.getByRole("button", { name: "Select product Oat milk" }));

  view.rerender(<RecoveryEvidenceSection {...commonProps} disabled />);
  expect(screen.getByRole("button", { name: "Assign detection to receipt line Whole milk" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Select product Oat milk" })).toBeDisabled();
  expect(screen.getByLabelText("Search products for recovery assignment").props.editable).toBe(false);
  expect(screen.getByRole("button", { name: "Assign to selected line" })).toBeDisabled();

  view.rerender(<RecoveryEvidenceSection {...commonProps} disabled={false} />);
  fireEvent.press(screen.getByRole("button", { name: "Assign to selected line" }));
  await waitFor(() => expect(onAssign).toHaveBeenCalledWith({
    photo,
    candidate: photo.candidates[0],
    line,
    productId: "product-oat",
  }));
});

test("grouped recovery photo assigns different detections to different receipt lines", async () => {
  const secondLine: ReceiptLineCandidate = {
    ...line,
    id: "line-oat",
    sequence: 2,
    rawText: "Oat milk",
    paidAmount: eur(249),
  };
  const photo = recoveryPhoto();
  photo.candidates.push({
    ...photo.candidates[0]!,
    id: "candidate-oat",
    clientCandidateId: "client-candidate-oat",
    label: "Oat milk",
    productId: "product-oat",
    suggestedLineId: secondLine.id,
    suggestedLineScore: 0.96,
  });
  const onAssign = jest.fn(async () => true);

  render(
    <RecoveryEvidenceSection
      draftId="draft-rendered"
      photos={[photo]}
      pendingUpload={null}
      lines={[line, secondLine]}
      unresolvedLines={[line, secondLine]}
      products={recoveryProducts}
      disabled={false}
      onChoosePhoto={jest.fn()}
      onTakePhoto={jest.fn()}
      onRetryUpload={jest.fn(async () => true)}
      onRefresh={jest.fn(async () => true)}
      onRetryDetection={jest.fn(async () => true)}
      onSearchExternal={jest.fn(async () => [])}
      onImportExternalProduct={jest.fn(async () => null)}
      onAssign={onAssign}
      onClearAssignment={jest.fn()}
      onReject={jest.fn(async () => true)}
    />,
  );

  fireEvent.press(screen.getAllByRole("button", { name: "Assign detection" })[0]!);
  fireEvent.press(screen.getByRole("button", { name: "Assign detection to receipt line Whole milk" }));
  fireEvent.press(screen.getByRole("button", { name: "Assign to selected line" }));

  await waitFor(() => expect(onAssign).toHaveBeenNthCalledWith(1, {
    photo,
    candidate: photo.candidates[0],
    line,
    productId: "product-milk",
  }));

  await waitFor(() => expect(screen.getAllByRole("button", { name: "Assign detection" })).toHaveLength(2));

  fireEvent.press(screen.getAllByRole("button", { name: "Assign detection" })[1]!);
  fireEvent.press(screen.getByRole("button", { name: "Assign detection to receipt line Oat milk" }));
  fireEvent.press(screen.getByRole("button", { name: "Assign to selected line" }));

  await waitFor(() => expect(onAssign).toHaveBeenNthCalledWith(2, {
    photo,
    candidate: photo.candidates[1],
    line: secondLine,
    productId: "product-oat",
  }));
});

test("recovery assignment imports an external catalogue result before the explicit line mutation", async () => {
  const photo = recoveryPhoto();
  const external: ExternalProductCandidate = {
    barcode: "7622300318178",
    displayName: "Philadelphia So leicht",
    quantityText: "175 g",
  };
  const imported: ProductOption = {
    id: "gtin:7622300318178",
    kind: "packaged",
    displayName: external.displayName,
    barcode: external.barcode,
  };
  const onSearchExternal = jest.fn(async () => [external]);
  const onImportExternalProduct = jest.fn(async () => imported);
  const onAssign = jest.fn(async () => true);

  render(
    <RecoveryEvidenceSection
      draftId="draft-rendered"
      photos={[photo]}
      pendingUpload={null}
      lines={[line]}
      unresolvedLines={[line]}
      products={recoveryProducts}
      disabled={false}
      onChoosePhoto={jest.fn()}
      onTakePhoto={jest.fn()}
      onRetryUpload={jest.fn(async () => true)}
      onRefresh={jest.fn(async () => true)}
      onRetryDetection={jest.fn(async () => true)}
      onSearchExternal={onSearchExternal}
      onImportExternalProduct={onImportExternalProduct}
      onAssign={onAssign}
      onClearAssignment={jest.fn()}
      onReject={jest.fn(async () => true)}
    />,
  );

  fireEvent.press(screen.getByRole("button", { name: "Assign detection" }));
  fireEvent.press(screen.getByRole("button", { name: "Assign detection to receipt line Whole milk" }));
  fireEvent.changeText(screen.getByLabelText("Search products for recovery assignment"), "Philadelphia");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts" }));

  await waitFor(() => expect(onSearchExternal).toHaveBeenCalledWith(line, "Philadelphia"));
  fireEvent.press(screen.getByRole("button", { name: `Import product ${external.displayName} ${external.barcode}` }));
  await waitFor(() => expect(onImportExternalProduct).toHaveBeenCalledWith(external));
  expect(onAssign).not.toHaveBeenCalled();
  await waitFor(() => expect(
    screen.getByRole("button", { name: `Select product ${imported.displayName}` }).props.accessibilityState,
  ).toEqual({ disabled: false, selected: true }));

  fireEvent.press(screen.getByRole("button", { name: "Assign to selected line" }));
  await waitFor(() => expect(onAssign).toHaveBeenCalledWith({
    photo,
    candidate: photo.candidates[0],
    line,
    productId: imported.id,
  }));
});

test("accepted recovery evidence exposes a direct assignment correction", () => {
  const photo = recoveryPhoto();
  photo.candidates[0] = {
    ...photo.candidates[0]!,
    state: "assigned",
    assignments: [{
      id: "assignment-milk",
      clientAssignmentId: "client-assignment-milk",
      lineId: line.id,
      productId: "product-milk",
      state: "accepted",
      confirmedByMemberId: "member-a",
      confirmedAt: "2026-11-24T08:01:00.000Z",
    }],
  };
  const onClearAssignment = jest.fn();

  render(
    <RecoveryEvidenceSection
      draftId="draft-rendered"
      photos={[photo]}
      pendingUpload={null}
      lines={[{ ...line, productId: "product-milk", productResolution: "recovery_photo" }]}
      unresolvedLines={[]}
      products={recoveryProducts}
      disabled={false}
      onChoosePhoto={jest.fn()}
      onTakePhoto={jest.fn()}
      onRetryUpload={jest.fn(async () => true)}
      onRefresh={jest.fn(async () => true)}
      onRetryDetection={jest.fn(async () => true)}
      onSearchExternal={jest.fn(async () => [])}
      onImportExternalProduct={jest.fn(async () => null)}
      onAssign={jest.fn(async () => true)}
      onClearAssignment={onClearAssignment}
      onReject={jest.fn(async () => true)}
    />,
  );

  fireEvent.press(screen.getByRole("button", { name: "Change assignment" }));

  expect(onClearAssignment).toHaveBeenCalledWith(expect.objectContaining({
    id: line.id,
    productId: "product-milk",
    productResolution: "recovery_photo",
  }));
});

test("recovery photos distinguish failed, in-progress, and completed empty detection", () => {
  const onRetryDetection = jest.fn(async () => true);
  const failed = { ...recoveryPhoto(), id: "failed", clientPhotoId: "failed", detection: { state: "failed" as const, error: "vision timeout" }, candidates: [] };
  const inProgress = { ...recoveryPhoto(), id: "running", clientPhotoId: "running", detection: { state: "in_progress" as const }, candidates: [] };
  const completed = { ...recoveryPhoto(), id: "empty", clientPhotoId: "empty", detection: { state: "completed" as const }, candidates: [] };

  render(
    <RecoveryEvidenceSection
      draftId="draft-rendered"
      photos={[failed, inProgress, completed]}
      pendingUpload={null}
      lines={[line]}
      unresolvedLines={[line]}
      products={recoveryProducts}
      disabled={false}
      onChoosePhoto={jest.fn()}
      onTakePhoto={jest.fn()}
      onRetryUpload={jest.fn(async () => true)}
      onRefresh={jest.fn(async () => true)}
      onRetryDetection={onRetryDetection}
      onSearchExternal={jest.fn(async () => [])}
      onImportExternalProduct={jest.fn(async () => null)}
      onAssign={jest.fn(async () => true)}
      onClearAssignment={jest.fn()}
      onReject={jest.fn(async () => true)}
    />,
  );

  expect(screen.getByText(/Package detection failed · vision timeout/)).toBeTruthy();
  expect(screen.getByText("Package detection is in progress.")).toBeTruthy();
  expect(screen.getByText("No package detections were proposed. The photo is retained for retry or manual reconciliation.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Retry detection" }));
  expect(onRetryDetection).toHaveBeenCalledWith(failed);
});
