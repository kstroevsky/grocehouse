import { act, renderHook } from "@testing-library/react-native";
import { saveManualProductField, type ProductDetail } from "../../api";
import { useProductWorkflow } from "../productWorkflow";

jest.mock("../../api", () => ({ saveManualProductField: jest.fn() }));

function detail(revision: string): ProductDetail {
  return {
    product: { id: "beans", kind: "generic", displayName: "Beans" }, fields: [], publicPrices: [],
    manualRevisions: { ingredients: revision, allergens: revision, nutriments: revision },
  };
}

test("online corrections retry with their original identity and do not report a superseded save as current", async () => {
  const save = jest.mocked(saveManualProductField);
  const nextOperationId = jest.fn().mockReturnValueOnce("operation-one").mockReturnValueOnce("operation-two");
  const setMessage = jest.fn();
  const { result } = renderHook(() => useProductWorkflow({
    initialReturnTo: "kitchen", nextOperationId, setMessage,
    showProductScreen: jest.fn(), isReturnTargetCurrent: () => true,
    runBusy: async work => {
      try { await work(); return true; } catch { return false; }
    },
  }));
  act(() => result.current.setProductDetail(detail("a".repeat(64))));
  const field = { fieldName: "nutriments" as const, expectedRevision: "a".repeat(64), value: { fat_100g: 0 } };
  save.mockRejectedValueOnce(new Error("Response lost"))
    .mockResolvedValueOnce({ detail: detail("b".repeat(64)), receipt: { revision: "b".repeat(64) } })
    .mockResolvedValueOnce({ detail: detail("d".repeat(64)), receipt: { revision: "c".repeat(64) } });
  await act(async () => { expect(await result.current.saveManualProductFact(field)).toBe(false); });
  expect(setMessage).not.toHaveBeenCalled();
  await act(async () => { expect(await result.current.saveManualProductFact(field)).toBe(true); });
  expect(save.mock.calls[0]).toEqual(save.mock.calls[1]);
  expect(nextOperationId).toHaveBeenCalledTimes(1);
  expect(setMessage).toHaveBeenCalledTimes(1);
  await act(async () => {
    expect(await result.current.saveManualProductFact({ ...field, expectedRevision: "b".repeat(64), value: { fat_100g: 1 } })).toBe(false);
  });
  expect(save.mock.calls[2]?.[1].operationId).toBe("operation-two");
  expect(result.current.productDetail?.manualRevisions?.nutriments).toBe("d".repeat(64));
  expect(setMessage).toHaveBeenCalledTimes(1);
});
