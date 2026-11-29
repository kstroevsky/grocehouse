import { fireEvent, render, screen } from "@testing-library/react-native";
import type { MinimumStockRule, PantryItem, ShoppingIntent } from "../../api";
import { RestockScreen, restockEditors } from "../restockScreen";

const pantry: PantryItem[] = [{
  lotId: "lot-milk",
  productId: "product-milk",
  displayName: "Whole milk",
  remaining: 1,
  acquired: 1,
  unit: "piece",
}];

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

test("restock editors preserve persisted rules even after stock reaches zero", () => {
  expect(restockEditors([], [rule])).toEqual([
    expect.objectContaining({ productId: "product-milk", unit: "piece", rule }),
  ]);
});

test("restock screen saves explicit minimums and renders server-derived suggestions", () => {
  const onSave = jest.fn();
  const onRemove = jest.fn();
  render(
    <RestockScreen
      pantry={pantry}
      rules={[rule]}
      intents={[intent]}
      busy={false}
      message={null}
      error={null}
      onSave={onSave}
      onRemove={onRemove}
      onRefresh={jest.fn()}
      onBack={jest.fn()}
    />,
  );

  expect(screen.getByText("Restock 3×")).toBeTruthy();
  fireEvent.changeText(screen.getByLabelText("Minimum stock for Whole milk"), "3");
  fireEvent.changeText(screen.getByLabelText("Restock target for Whole milk"), "5");
  fireEvent.press(screen.getByRole("button", { name: "Update minimum" }));
  expect(onSave).toHaveBeenCalledWith("product-milk", "piece", 3, 5);

  fireEvent.press(screen.getByRole("button", { name: "Remove minimum" }));
  expect(onRemove).toHaveBeenCalledWith("product-milk");
});

test("restock editor clears the removed persisted minimum", () => {
  const props = {
    pantry,
    intents: [] as ShoppingIntent[],
    busy: false,
    message: null,
    error: null,
    onSave: jest.fn(),
    onRemove: jest.fn(),
    onRefresh: jest.fn(),
    onBack: jest.fn(),
  };
  const view = render(<RestockScreen {...props} rules={[rule]} />);

  fireEvent.changeText(screen.getByLabelText("Minimum stock for Whole milk"), "3");
  view.rerender(<RestockScreen {...props} rules={[]} />);

  expect(screen.getByLabelText("Minimum stock for Whole milk").props.value).toBe("");
});
