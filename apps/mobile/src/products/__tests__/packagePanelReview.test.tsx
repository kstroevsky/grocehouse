import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { ManualProductEditor } from "../manualProductEditor";
import type { PackagePanel } from "../packagePanel";

const detail = {
  product: { id: "food", displayName: "Oats", kind: "packaged" as const, barcode: "4006381333931" },
  fields: [], publicPrices: [], manualRevisions: { ingredients: "a", allergens: "b", nutriments: "c" },
};

function panel(): PackagePanel {
  return {
    uri: "file:///test/panel.jpg", release: jest.fn(), heading: "je 100 g",
    crop: { originX: 0, originY: 10, width: 400, height: 300 },
    rows: [
      { key: "fat_100g", text: "Fett 0 g", value: 0 },
      { key: "proteins_100g", text: "Eiweiß 3,2 g", value: 3.2 },
    ],
  };
}

test("package proposals require package confirmation, row selection and a separate guarded save", async () => {
  const photo = { ...panel(), adjacentHeading: "Per serving" };
  const capture = jest.fn(async () => photo);
  const save = jest.fn(async () => true);
  render(<ManualProductEditor detail={detail} busy={false} capturePanel={capture} onSaveManualField={save} />);
  await act(async () => fireEvent.press(screen.getByLabelText("Choose nutrition panel")));
  expect(capture).toHaveBeenCalledWith("gallery");
  expect(screen.getByText(/“Per serving” column on the right is excluded/)).toBeTruthy();
  expect(screen.getByLabelText("Confirm this product and package")).toBeDisabled();
  fireEvent(screen.getByLabelText("Nutrition panel crop"), "load");
  expect(screen.getByLabelText("Select Fett 0 g")).toBeDisabled();
  fireEvent.press(screen.getByLabelText("Confirm this product and package"));
  expect(screen.getByLabelText("Copy selected values to editor")).toBeDisabled();
  fireEvent.press(screen.getByLabelText("Select Fett 0 g"));
  fireEvent.press(screen.getByLabelText("Copy selected values to editor"));
  expect(photo.release).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Fat per 100 g")).toHaveProp("value", "0");
  expect(screen.getByLabelText("Protein per 100 g")).toHaveProp("value", "");
  await act(async () => fireEvent.press(screen.getByLabelText("Save nutrition")));
  expect(save).toHaveBeenCalledWith({ fieldName: "nutriments", expectedRevision: "c", value: { fat_100g: 0 } });
});

test("cancel and late recognition after revision changes release temporary crops without writes", async () => {
  const first = panel();
  const late = panel();
  let resolve!: (p: PackagePanel) => void;
  const wait = new Promise<PackagePanel>(done => { resolve = done; });
  const capture = jest.fn().mockResolvedValueOnce(first).mockReturnValueOnce(wait);
  const save = jest.fn();
  const view = render(<ManualProductEditor detail={detail} busy={false} capturePanel={capture} onSaveManualField={save} />);
  await act(async () => fireEvent.press(screen.getByLabelText("Photograph nutrition panel")));
  fireEvent.press(screen.getByLabelText("Discard panel photo"));
  expect(first.release).toHaveBeenCalledTimes(1);
  fireEvent.press(screen.getByLabelText("Photograph nutrition panel"));
  const changed = { ...detail, manualRevisions: { ...detail.manualRevisions, nutriments: "new" } };
  view.rerender(<ManualProductEditor detail={changed} busy={false} capturePanel={capture} onSaveManualField={save} />);
  await act(async () => { resolve(late); await wait; });
  expect(late.release).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText("Nutrition panel crop")).toBeNull();
  expect(save).not.toHaveBeenCalled();
});

test("package changes release an open review and a failed preview cannot be confirmed", async () => {
  const first = panel();
  const second = panel();
  const save = jest.fn();
  const capture = jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const props = { capturePanel: capture, busy: false, onSaveManualField: save };
  const view = render(<ManualProductEditor {...props} detail={detail} />);
  await act(async () => fireEvent.press(screen.getByLabelText("Choose nutrition panel")));
  const changed = { ...detail, fields: [{ fieldName: "quantity_text", value: "500 g", provider: "openfoodfacts",
    userOverride: false, fetchedAt: "2026-12-01T10:00:00Z" }] };
  view.rerender(<ManualProductEditor {...props} detail={changed} />);
  expect(first.release).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText("Nutrition panel crop")).toBeNull();
  await act(async () => fireEvent.press(screen.getByLabelText("Choose nutrition panel")));
  expect(screen.getByText(/Oats · 4006381333931 · 500 g/)).toBeTruthy();
  fireEvent(screen.getByLabelText("Nutrition panel crop"), "error");
  expect(screen.queryByLabelText("Confirm this product and package")).toBeNull();
  expect(second.release).toHaveBeenCalledTimes(1);
  expect(save).not.toHaveBeenCalled();
});
