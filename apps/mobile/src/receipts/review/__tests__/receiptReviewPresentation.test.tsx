import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { ComponentProps } from "react";
import { eur, type ReceiptLineCandidate } from "@groceries/domain";
import { useCameraPermissions } from "expo-camera";
import { BackHandler } from "react-native";
import type { ExternalProductCandidate, ProductOption, RecoveryPhoto } from "../../../api";
import { ProductIdentitySection, RecoveryEvidenceSection, ReviewSection } from "../receiptReviewPresentation";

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
  onMatch = jest.fn(),
  picking = true,
) {
  render(
    <ProductIdentitySection
      lines={[identityLine]}
      products={products}
      matchingLineId={picking ? identityLine.id : null}
      search=""
      disabled={false}
      onSearch={jest.fn()}
      onToggleMatch={jest.fn()}
      onCreate={jest.fn()}
      onCreateGeneric={jest.fn()}
      onMatch={onMatch}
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

function renderRecoverySection(overrides: Partial<ComponentProps<typeof RecoveryEvidenceSection>> = {}) {
  return render(<RecoveryEvidenceSection {...{
    draftId: "draft-rendered",
    photos: [recoveryPhoto()],
    pendingUpload: null,
    lines: [line],
    unresolvedLines: [line],
    products: recoveryProducts,
    disabled: false,
    onChoosePhoto: jest.fn(),
    onTakePhoto: jest.fn(),
    onRetryUpload: jest.fn(async () => true),
    onRefresh: jest.fn(async () => true),
    onRetryDetection: jest.fn(async () => true),
    onSearchExternal: jest.fn(async () => []),
    onImportExternalProduct: jest.fn(async () => null),
    onAssign: jest.fn(async () => true),
    onClearAssignment: jest.fn(),
    onReject: jest.fn(async () => true),
    ...overrides,
  }} />);
}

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
  let finishAssignment!: (success: boolean) => void;
  const onAssign = jest.fn(() => new Promise<boolean>((resolve) => {
    finishAssignment = resolve;
  }));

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

  expect(onAssign).toHaveBeenNthCalledWith(1, {
    photo,
    candidate: photo.candidates[0],
    line,
    productId: "product-milk",
  });
  expect(screen.getByRole("button", { name: "Close assignment" })).toBeVisible();

  await act(async () => finishAssignment(true));
  expect(screen.getAllByRole("button", { name: "Assign detection" })).toHaveLength(2);

  fireEvent.press(screen.getAllByRole("button", { name: "Assign detection" })[1]!);
  fireEvent.press(screen.getByRole("button", { name: "Assign detection to receipt line Oat milk" }));
  fireEvent.press(screen.getByRole("button", { name: "Assign to selected line" }));

  expect(onAssign).toHaveBeenNthCalledWith(2, {
    photo,
    candidate: photo.candidates[1],
    line: secondLine,
    productId: "product-oat",
  });
  await act(async () => finishAssignment(true));
  expect(onAssign).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("button", { name: "Close assignment" })).toBeNull();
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
  fireEvent.press(await screen.findByRole("button", { name: `Import product ${external.displayName} ${external.barcode}` }));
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
  const inProgress = { ...recoveryPhoto(), id: "running", clientPhotoId: "running", detection: { state: "in_progress" as const, retryAvailable: false }, candidates: [] };
  const stalled = { ...recoveryPhoto(), id: "stalled", clientPhotoId: "stalled", detection: { state: "in_progress" as const, retryAvailable: true }, candidates: [] };
  const completed = { ...recoveryPhoto(), id: "empty", clientPhotoId: "empty", detection: { state: "completed" as const }, candidates: [] };

  render(
    <RecoveryEvidenceSection
      draftId="draft-rendered"
      photos={[failed, inProgress, stalled, completed]}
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
  expect(screen.getAllByText(/Package detection is in progress\. Results refresh automatically/)).toHaveLength(2);
  expect(screen.getByText("No package detections were proposed. The photo is retained for manual reconciliation. Choose another photo to retry recognition.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Retry detection" }));
  expect(onRetryDetection).toHaveBeenCalledWith(failed);
  expect(screen.getAllByRole("button", { name: "Retry stalled detection" })).toHaveLength(1);
  fireEvent.press(screen.getByRole("button", { name: "Retry stalled detection" }));
  expect(onRetryDetection).toHaveBeenCalledWith(stalled);
});

test("grouped recovery ignores slow catalogue results after selecting a different receipt line", async () => {
  const secondLine = { ...line, id: "line-oat", rawText: "Oat milk" };
  let resolveSearch!: (products: ExternalProductCandidate[]) => void;
  const onSearchExternal = jest.fn(() => new Promise<ExternalProductCandidate[]>((resolve) => {
    resolveSearch = resolve;
  }));
  renderRecoverySection({
    lines: [line, secondLine],
    unresolvedLines: [line, secondLine],
    onSearchExternal,
  });

  fireEvent.press(screen.getByRole("button", { name: "Assign detection" }));
  fireEvent.changeText(screen.getByLabelText("Search products for recovery assignment"), "Milch");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts" }));
  expect(screen.getByText("Searching product catalogue…")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Assign detection to receipt line Oat milk" }));

  await act(async () => resolveSearch([{ barcode: "4001234567890", displayName: "Old search milk" }]));
  expect(screen.queryByRole("button", { name: "Import product Old search milk 4001234567890" })).toBeNull();
  expect(screen.queryByText("Searching product catalogue…")).toBeNull();
  expect(onSearchExternal).toHaveBeenCalledWith(line, "Milch");
});

test("grouped recovery keeps its editor usable when catalogue search fails or is empty", async () => {
  const onSearchExternal = jest.fn()
    .mockRejectedValueOnce(new Error("network offline"))
    .mockResolvedValueOnce([]);
  renderRecoverySection({ onSearchExternal });

  fireEvent.press(screen.getByRole("button", { name: "Assign detection" }));
  fireEvent.changeText(screen.getByLabelText("Search products for recovery assignment"), "Milk");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts" }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/Catalogue lookup or import failed/));
  expect(screen.getByRole("button", { name: "Search Open Food Facts" }).props.accessibilityState?.disabled).toBeFalsy();

  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts" }));
  await waitFor(() => expect(screen.getByText(/No catalogue products found/)).toBeTruthy());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(onSearchExternal).toHaveBeenCalledTimes(2);
});

test("grouped recovery ignores an imported product when the user changes receipt lines", async () => {
  const secondLine = { ...line, id: "line-oat", rawText: "Oat milk" };
  const external = { barcode: "4001234567890", displayName: "Imported oat" };
  let resolveImport!: (product: ProductOption) => void;
  const onImportExternalProduct = jest.fn(() => new Promise<ProductOption>((resolve) => {
    resolveImport = resolve;
  }));
  renderRecoverySection({
    lines: [line, secondLine],
    unresolvedLines: [line, secondLine],
    onSearchExternal: jest.fn(async () => [external]),
    onImportExternalProduct,
  });

  fireEvent.press(screen.getByRole("button", { name: "Assign detection" }));
  fireEvent.changeText(screen.getByLabelText("Search products for recovery assignment"), "Oat");
  fireEvent.press(screen.getByRole("button", { name: "Search Open Food Facts" }));
  await screen.findByRole("button", { name: "Import product Imported oat 4001234567890" });
  fireEvent.press(screen.getByRole("button", { name: "Import product Imported oat 4001234567890" }));
  fireEvent.press(screen.getByRole("button", { name: "Assign detection to receipt line Oat milk" }));
  await act(async () => resolveImport({ id: "imported-oat", kind: "packaged", displayName: "Imported oat" }));

  expect(screen.queryByRole("button", { name: "Select product Imported oat" })).toBeNull();
  expect(screen.getByRole("button", { name: "Select detected product Whole milk" }).props.accessibilityState?.selected).toBe(true);
  expect(onImportExternalProduct).toHaveBeenCalledWith(external);
});

test("review rejects blank and inexact prices and preserves explicit zero and negative cents", () => {
  const save = jest.fn(async () => {});
  render(<ReviewSection title="Review" lines={[line]} onSaveAmount={save} />);
  const input = screen.getByLabelText("Amount for Whole milk");
  const button = () => screen.getByRole("button", { name: "Save Whole milk amount" });
  for (const invalid of ["", "  ", "1,005", "1e2", "1.", "9007199254740992"]) {
    fireEvent.changeText(input, invalid);
    expect(button()).toBeDisabled();
  }
  expect(save).not.toHaveBeenCalled();
  for (const [value, minor] of [["0", 0], ["-0,09", -9], ["1.99", 199]] as const) {
    fireEvent.changeText(input, value);
    fireEvent.press(button());
    expect(save).toHaveBeenLastCalledWith(line, minor, minor === 199 ? 0 : value.length);
  }
});

test("retailer label suggestions require a deliberate product match", () => {
  const product: ProductOption = { id: "milk", kind: "packaged", displayName: "Whole milk" };
  const pending = { ...line, rawText: "Whole mi lk", productId: "ocr:pending", suggestedProductId: product.id };
  const match = jest.fn();
  renderIdentitySection(undefined, pending, [product], match, false);
  expect(screen.getByText("New label · identity not saved")).toBeTruthy();
  expect(match).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Match with Whole milk" }));
  expect(match).toHaveBeenCalledWith(pending, product);
});

test("suggestions do not expose unavailable catalog entries", () => {
  renderIdentitySection(undefined, { ...line, suggestedProductId: "unavailable" }, [], jest.fn(), false);
  expect(screen.queryByText(/Similar label at this retailer/)).toBeNull();
});

test.each(["deposit", "stock"] as const)("uncertain deposit requires an explicit %s decision and valid price", (role) => {
  const unknown: ReceiptLineCandidate = { ...line, role: "other", rawText: "Pfardartikel", confidence: 0 };
  const save = jest.fn(async () => {});
  render(<ReviewSection title="Review" allowRoleChoice lines={[unknown]} onSaveAmount={save} />);
  expect(screen.queryByRole("button", { name: "Save Pfardartikel amount" })).toBeNull();
  const amount = screen.getByLabelText("Amount for Pfardartikel");
  fireEvent.changeText(amount, "");
  expect(screen.getByRole("button", { name: "Save as deposit" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Save as stock item" })).toBeDisabled();
  fireEvent.changeText(amount, "0,50");
  expect(save).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: role === "deposit" ? "Save as deposit" : "Save as stock item" }));
  expect(save).toHaveBeenCalledWith(unknown, 50, 4, role);
});

test("one-item review verifies the unchanged price and count in a single guarded request", () => {
  const pending = { ...line, acquisitionQuantity: undefined, confidence: 0.2 };
  const save = jest.fn(async () => true);
  const amount = jest.fn(async () => {});
  render(<ReviewSection title="Review" parserVersion="android-tilted-review-v9" lines={[pending]}
    reviewRevision={7} onSaveQuantity={save} onSaveAmount={amount} />);
  const button = () => screen.queryByRole("button", { name: /Save 1 item at 1,99/ });
  expect(button()).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Amount for Whole milk"), "1,50");
  expect(button()).toBeNull();
  fireEvent.changeText(screen.getByLabelText("Amount for Whole milk"), "1,99");
  fireEvent.press(button()!);
  expect(save).toHaveBeenCalledWith(pending, {
    acquisitionQuantity: { value: 1, unit: "piece" }, packageQuantity: null, verifiedPaidMinor: 199,
  }, 7);
  expect(amount).not.toHaveBeenCalled();
  fireEvent.press(screen.getByRole("button", { name: "Correct quantity for Whole milk" }));
  expect(button()).toBeNull();
});

test.each(["Apfel KG", "Milch 500ml", "Lose Birnen", "2 x Brot"])("no shortcut for %s", (rawText) => {
  render(<ReviewSection title="Review" parserVersion="android-column-review-v7"
    lines={[{ ...line, rawText, confidence: 0.2, acquisitionQuantity: undefined }]}
    reviewRevision={7} onSaveQuantity={jest.fn()} onSaveAmount={jest.fn()} />);
  expect(screen.queryByRole("button", { name: /Save 1 item/ })).toBeNull();
});

test("weighed review keeps gram precision and cannot use the single-item shortcut", async () => {
  const mass = { value: 4.418, unit: "kg" as const };
  const melon: ReceiptLineCandidate = {
    ...line, rawText: "Melon", confidence: 0.2, paidAmount: eur(658), acquisitionQuantity: mass,
    priceBasis: { kind: "mass", paid: eur(658), quantity: mass },
  };
  const amount = jest.fn(async () => {});
  const correction = jest.fn(async () => true);
  render(<ReviewSection title="Review" parserVersion="android-column-review-v7" lines={[melon]}
    reviewRevision={3} onSaveAmount={amount} onSaveQuantity={correction} />);
  expect(screen.getByText("Acquired: 4.418 kg")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Save 1 item/ })).toBeNull();
  fireEvent.press(screen.getByLabelText("Correct quantity for Melon"));
  const value = screen.getByLabelText("Acquired quantity for Melon");
  expect(value).toHaveProp("value", "4.418");
  fireEvent.changeText(value, "4,417");
  await act(async () => fireEvent.press(screen.getByLabelText("Save quantity for Melon")));
  expect(correction).toHaveBeenCalledWith(melon, { acquisitionQuantity: { value: 4.417, unit: "kg" }, packageQuantity: null }, 3);
  expect(amount).not.toHaveBeenCalled();
});

test("using a pack total previews the new basis and requires a separate guarded save", async () => {
  const waffles: ReceiptLineCandidate = {
    ...line, rawText: "Waffles 6 × 90 g", paidAmount: eur(486),
    acquisitionQuantity: { value: 2, unit: "piece" }, packageQuantity: { value: 540, unit: "g" },
    priceBasis: { kind: "package", paid: eur(486), packages: 2 },
  };
  const save = jest.fn(async () => true);
  render(<ReviewSection title="Review" lines={[waffles]} reviewRevision={9} onSaveQuantity={save} onSaveAmount={jest.fn()} />);
  fireEvent.press(screen.getByLabelText(`Correct quantity for ${waffles.rawText}`));
  fireEvent.press(screen.getByLabelText("Use total 1080 g"));
  expect(save).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("Use total 1080 g")).toBeNull();
  await act(async () => fireEvent.press(screen.getByLabelText(`Save quantity for ${waffles.rawText}`)));
  expect(save).toHaveBeenCalledWith(waffles, { acquisitionQuantity: { value: 1080, unit: "g" }, packageQuantity: null }, 9);
});
