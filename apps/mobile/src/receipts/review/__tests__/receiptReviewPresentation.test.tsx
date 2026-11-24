import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { eur, type ReceiptLineCandidate } from "@groceries/domain";
import { useCameraPermissions } from "expo-camera";
import { BackHandler } from "react-native";
import { ProductIdentitySection } from "../receiptReviewPresentation";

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

function renderIdentitySection(onBarcodeLookup = jest.fn(async () => {})) {
  render(
    <ProductIdentitySection
      lines={[line]}
      products={[]}
      matchingLineId={line.id}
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
