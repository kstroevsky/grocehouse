import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { fetchPurchaseDetail, type PurchaseDetail, type PurchaseItem } from "../../api";
import { HistoryScreen } from "../historyScreen";

jest.mock("../../api", () => ({ ...jest.requireActual("../../api"), fetchPurchaseDetail: jest.fn() }));

const fetchDetailMock = jest.mocked(fetchPurchaseDetail);
const purchases: PurchaseItem[] = [
  { id: "purchase-a", receiptDraftId: "draft-a", storeName: "First Market", purchasedAt: "2026-12-01T10:00:00Z", printedTotalMinor: 100, lineCount: 2 },
  { id: "purchase-b", receiptDraftId: "draft-b", storeName: "Second Market", purchasedAt: "2026-12-02T10:00:00Z", printedTotalMinor: 200, lineCount: 1 },
];

function detail(id: string, rawText: string): PurchaseDetail {
  return {
    purchase: { ...purchases.find((item) => item.id === id)!, currency: "EUR" },
    lines: [{ id: `${id}-line`, sourceCandidateId: `${id}-candidate`, sequence: 1,
      rawText, role: "stock", paidMinor: 0, currency: "EUR",
      acquisitionQuantity: 2, acquisitionUnit: "piece" }],
  };
}

function showHistory(purchaseSnapshotGeneration = 0) {
  return <HistoryScreen purchases={purchases} prices={[]} movements={[]}
    matchingMetrics={null} purchaseSnapshotGeneration={purchaseSnapshotGeneration} onBack={() => undefined} />;
}

afterEach(() => fetchDetailMock.mockReset());

test("expands purchase line evidence and retains the History search when collapsed", async () => {
  fetchDetailMock.mockResolvedValue(detail("purchase-a", "SAVED APPLES"));
  render(showHistory());
  fireEvent.changeText(screen.getByLabelText("Search loaded household purchases"), "First");
  fireEvent.press(screen.getByRole("button", { name: "View purchase lines" }));
  await waitFor(() => expect(screen.getByText("1. SAVED APPLES")).toBeTruthy());
  expect(screen.getByText("0,00 € · stock")).toBeTruthy();
  expect(screen.getByText("Recorded quantity · 2×")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Hide purchase lines" }));
  expect(screen.queryByText("1. SAVED APPLES")).toBeNull();
  expect(screen.getByLabelText("Search loaded household purchases").props.value).toBe("First");
  expect(fetchDetailMock).toHaveBeenCalledWith("purchase-a");
});

test("ignores stale purchase responses when switching cards", async () => {
  let resolveFirst: (value: PurchaseDetail) => void = () => undefined;
  fetchDetailMock.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
    .mockResolvedValueOnce(detail("purchase-b", "SECOND ITEM"));
  render(showHistory());
  fireEvent.press(screen.getAllByRole("button", { name: "View purchase lines" })[0]);
  fireEvent.press(screen.getByRole("button", { name: "View purchase lines" }));
  await waitFor(() => expect(screen.getByText("1. SECOND ITEM")).toBeTruthy());
  await act(async () => { resolveFirst(detail("purchase-a", "STALE ITEM")); });
  expect(screen.queryByText("1. STALE ITEM")).toBeNull();
  expect(fetchDetailMock).toHaveBeenCalledTimes(2);
});

test("retries failed detail reads and invalidates responses when the household snapshot changes", async () => {
  fetchDetailMock.mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce(detail("purchase-a", "RETRIED ITEM"))
    .mockResolvedValueOnce(detail("purchase-a", "NEW SNAPSHOT ITEM"));
  const view = render(showHistory());
  fireEvent.press(screen.getAllByRole("button", { name: "View purchase lines" })[0]);
  await waitFor(() => expect(screen.getByText("Could not load purchase lines: Offline")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Retry purchase lines" }));
  await waitFor(() => expect(screen.getByText("1. RETRIED ITEM")).toBeTruthy());
  view.rerender(showHistory(1));
  await waitFor(() => expect(screen.getByText("1. NEW SNAPSHOT ITEM")).toBeTruthy());
  expect(screen.queryByText("1. RETRIED ITEM")).toBeNull();
});
