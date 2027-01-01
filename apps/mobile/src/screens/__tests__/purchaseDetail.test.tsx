import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { fetchPurchaseDetail, type PriceHistoryItem, type PurchaseDetail, type PurchaseItem } from "../../api";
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

const price: PriceHistoryItem = {
  id: "price-a", purchaseId: "purchase-a", purchaseLineId: "purchase-a-line", productId: "product-a",
  displayName: "Apples", rawText: "APPLES", storeName: "First Market",
  observedAt: "2026-12-01T10:00:00Z", paidMinor: 100, currency: "EUR",
  basis: { kind: "line", paid: { minor: 100, currency: "EUR" } },
};

function showPriceHistory(prices: PriceHistoryItem[] = [price]) {
  return <HistoryScreen purchases={[]} prices={prices} movements={[]} matchingMetrics={null} onBack={() => undefined} />;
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

test("opens the exact confirmed source line from price history when its purchase is outside loaded pages", async () => {
  fetchDetailMock.mockResolvedValue(detail("purchase-a", "SAVED APPLES"));
  render(showPriceHistory());
  fireEvent.press(screen.getByRole("button", { name: "View source purchase line for Apples" }));
  await waitFor(() => expect(screen.getByText("1. SAVED APPLES")).toBeTruthy());
  expect(screen.getByText(/Source purchase · First Market/)).toBeTruthy();
  expect(screen.getByText("Recorded quantity · 2×")).toBeTruthy();
  expect(fetchDetailMock).toHaveBeenCalledWith("purchase-a");
  fireEvent.press(screen.getByRole("button", { name: "Hide source line for Apples" }));
  expect(screen.queryByText("1. SAVED APPLES")).toBeNull();
});

test("price history exposes only the matching line, and older cached prices remain readable", async () => {
  fetchDetailMock.mockResolvedValue({ ...detail("purchase-a", "SAVED APPLES"), lines: [
    ...detail("purchase-a", "SAVED APPLES").lines,
    { ...detail("purchase-a", "SAVED PEARS").lines[0]!, id: "purchase-a-other", sequence: 2 },
  ] });
  render(showPriceHistory([
    { ...price, id: "legacy-price", purchaseId: undefined, displayName: "Old price" },
    price,
    { ...price, id: "price-b", purchaseLineId: "purchase-a-other", displayName: "Pears" },
  ]));
  expect(screen.queryByRole("button", { name: "View source purchase line for Old price" })).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "View source purchase line for Apples" }));
  await waitFor(() => expect(screen.getByText("1. SAVED APPLES")).toBeTruthy());
  expect(screen.queryByText("2. SAVED PEARS")).toBeNull();
  fireEvent.press(screen.getByRole("button", { name: "View source purchase line for Pears" }));
  expect(screen.queryByText("1. SAVED APPLES")).toBeNull();
  expect(screen.getByText("2. SAVED PEARS")).toBeTruthy();
  expect(fetchDetailMock).toHaveBeenCalledTimes(1);
});

test("price source reads support retry and ignore a response after collapse", async () => {
  let resolveLate: (value: PurchaseDetail) => void = () => undefined;
  fetchDetailMock.mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce(detail("purchase-a", "RECOVERED APPLES"))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve; }));
  render(showPriceHistory());
  fireEvent.press(screen.getByRole("button", { name: "View source purchase line for Apples" }));
  await waitFor(() => expect(screen.getByText("Could not load source purchase line: Offline")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Retry source purchase line" }));
  await waitFor(() => expect(screen.getByText("1. RECOVERED APPLES")).toBeTruthy());
  fireEvent.press(screen.getByRole("button", { name: "Hide source line for Apples" }));
  fireEvent.press(screen.getByRole("button", { name: "View source purchase line for Apples" }));
  fireEvent.press(screen.getByRole("button", { name: "Hide source line for Apples" }));
  await act(async () => { resolveLate(detail("purchase-a", "STALE APPLES")); });
  expect(screen.queryByText("1. STALE APPLES")).toBeNull();
  expect(fetchDetailMock).toHaveBeenCalledTimes(3);
});

test("purchase expansion checks signed lines without adding tax or tender a second time", async () => {
  const purchase = detail("purchase-a", "APPLES");
  const base = purchase.lines[0]!;
  purchase.lines = ([
    ["stock", 110], ["discount", -25], ["deposit", 25], ["deposit", -20], ["bag", 10],
    ["tax", 7], ["tender", -100], ["total", 100],
  ] as const).map(([role, paidMinor], i) => ({
    ...base, role, paidMinor, sequence: i + 1, id: "line-" + i, sourceCandidateId: "candidate-" + i,
  }));
  purchase.purchase.lineCount = purchase.lines.length;
  fetchDetailMock.mockResolvedValue(purchase);
  render(showHistory());
  fireEvent.press(screen.getAllByRole("button", { name: "View purchase lines" })[0]);
  expect(await screen.findByText(/Confirmed lines add up to the recorded total · 1,00/)).toBeTruthy();
  expect(fetchDetailMock).toHaveBeenCalledTimes(1);
});

test("a difference in confirmed lines can indicate a partial purchase", async () => {
  const purchase = detail("purchase-b", "PARTIAL");
  purchase.lines[0]!.paidMinor = 125;
  fetchDetailMock.mockResolvedValue(purchase);
  render(showHistory());
  fireEvent.press(screen.getAllByRole("button", { name: "View purchase lines" })[1]);
  expect(await screen.findByText(/Confirmed lines total 1,25.*0,75.*below the recorded total/)).toBeTruthy();
  expect(screen.getByText(/Some lines may still be awaiting confirmation/)).toBeTruthy();
});

test("a paid price verifies its exact source, including the saved quantity basis", async () => {
  const purchase = detail("purchase-a", "APPLES");
  const basis = { kind: "piece", paid: { minor: 100, currency: "EUR" }, pieces: 2 } as const;
  purchase.lines[0] = { ...purchase.lines[0]!, productId: price.productId, paidMinor: 100, priceBasis: basis };
  fetchDetailMock.mockResolvedValue(purchase);
  const view = render(showPriceHistory([{ ...price, basis }]));
  fireEvent.press(screen.getByRole("button", { name: "View source purchase line for Apples" }));
  expect(await screen.findByText("Product, paid amount and price basis match the saved line.")).toBeTruthy();
  view.rerender(showPriceHistory([{ ...price, basis: { ...basis, pieces: 3 } }]));
  expect(screen.getByText("Price basis differs from the saved line.")).toBeTruthy();
  expect(screen.getByText("1. APPLES")).toBeTruthy();
  expect(fetchDetailMock).toHaveBeenCalledTimes(1);
});

test("unit price increase filter uses history outside search results and updates on pagination", () => {
  const make = (id: string, day: number, minor: number, grams: number): PriceHistoryItem => ({
    ...price, id, purchaseId: id, purchaseLineId: id + "-line", rawText: id,
    observedAt: `2026-12-0${day}T10:00:00Z`, paidMinor: minor,
    basis: { kind: "mass", paid: { minor, currency: "EUR" }, quantity: { value: grams, unit: "g" } },
  });
  const older = make("A", 1, 300, 1000);
  const latest = make("B", 2, 200, 500);
  const cheaper = make("C", 3, 300, 1000);
  const view = render(showPriceHistory([cheaper, latest]));
  fireEvent.press(screen.getByRole("button", { name: "Show unit price increases" }));
  expect(screen.getByText("No matching unit price increases in loaded receipts.")).toBeTruthy();
  view.rerender(showPriceHistory([cheaper, latest, older]));
  expect(screen.getByText("First Market · B")).toBeTruthy();
  expect(screen.queryByText("First Market · A")).toBeNull();
  expect(screen.queryByText("First Market · C")).toBeNull();
  fireEvent.changeText(screen.getByLabelText("Search loaded paid prices"), "C");
  expect(screen.getByText("No matching unit price increases in loaded receipts.")).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "Show all paid prices" }));
  expect(screen.getByText("First Market · C")).toBeTruthy();
  expect(screen.queryByText("First Market · B")).toBeNull();
  expect(fetchDetailMock).not.toHaveBeenCalled();
});

test("purchase history identifies uploaded bytes separately from manual entry", async () => {
  fetchDetailMock.mockResolvedValueOnce({
    ...detail("purchase-a", "APPLES"),
    receiptEvidence: {
      method: "manual-recovery", parserProvider: "manual-entry", parserVersion: "1",
      upload: { contentType: "image/jpeg", sizeBytes: 12345, sha256: "a".repeat(64) },
    },
  }).mockResolvedValueOnce({
    ...detail("purchase-b", "PEARS"),
    receiptEvidence: { method: "manual", parserProvider: "manual-entry", parserVersion: "1" },
  });
  render(showHistory());
  fireEvent.press(screen.getAllByRole("button", { name: "View purchase lines" })[0]);
  expect(await screen.findByText("Entered manually after photo recovery")).toBeTruthy();
  expect(screen.getByText("The uploaded image may be a converted copy.")).toBeTruthy();
  expect(screen.getByText(/Uploaded JPEG · 12345 bytes · SHA-256 aaaaaaaaaaaa/)).toBeTruthy();
  fireEvent.press(screen.getByRole("button", { name: "View purchase lines" }));
  expect(await screen.findByText("Entered manually without a receipt photo")).toBeTruthy();
  expect(screen.queryByText(/Uploaded JPEG/)).toBeNull();
});
