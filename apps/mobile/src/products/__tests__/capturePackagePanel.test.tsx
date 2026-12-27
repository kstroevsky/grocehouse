import * as picker from "expo-image-picker";
import { recognizePrivateReceiptImage } from "../../../modules/receipt-ocr";
import { normalizeImageSourceToJpeg, releaseNormalizedImageSource } from "../../media/imageSource";
import { capturePackagePanel } from "../capturePackagePanel";

jest.mock("expo-image-picker", () => ({
  requestCameraPermissionsAsync: jest.fn(), launchCameraAsync: jest.fn(), launchImageLibraryAsync: jest.fn(),
}));
jest.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  Directory: jest.fn((parent, name) => ({ uri: parent + "/" + name })),
  File: jest.fn(uri => ({ uri, size: 1024, parentDirectory: { uri: uri.slice(0, uri.lastIndexOf("/")) } })),
}));
jest.mock("../../../modules/receipt-ocr", () => ({ recognizePrivateReceiptImage: jest.fn() }));
jest.mock("../../media/imageSource", () => ({
  normalizeImageSourceToJpeg: jest.fn(), releaseNormalizedImageSource: jest.fn(),
}));

const original = "file:///cache/ImagePicker/panel.jpg";
const asset = (uri: string) => ({ canceled: false as const, assets: [{ uri, width: 3000, height: 4000 }] });

test("denied permission and cancellation never enter OCR", async () => {
  jest.mocked(picker.requestCameraPermissionsAsync).mockResolvedValueOnce({
    granted: false, canAskAgain: false, expires: "never", status: "denied" as picker.CameraPermissionResponse["status"],
  });
  await expect(capturePackagePanel("camera")).rejects.toThrow(/permission/);
  expect(picker.launchCameraAsync).not.toHaveBeenCalled();
  jest.mocked(picker.launchImageLibraryAsync).mockResolvedValueOnce({ canceled: true, assets: null });
  expect(await capturePackagePanel("gallery")).toBeNull();
  expect(normalizeImageSourceToJpeg).not.toHaveBeenCalled();
  expect(recognizePrivateReceiptImage).not.toHaveBeenCalled();
});

test("only private copies are processed and cleaned up on recognition failure", async () => {
  const choose = jest.mocked(picker.launchImageLibraryAsync);
  choose.mockResolvedValueOnce(asset("file:///gallery/original.jpg"));
  await expect(capturePackagePanel("gallery")).rejects.toThrow(/private image/);
  expect(releaseNormalizedImageSource).not.toHaveBeenCalled();
  choose.mockResolvedValueOnce(asset(original));
  jest.mocked(normalizeImageSourceToJpeg).mockResolvedValueOnce("normalized");
  jest.mocked(recognizePrivateReceiptImage).mockRejectedValueOnce(new Error("OCR unavailable"));
  await expect(capturePackagePanel("gallery")).rejects.toThrow(/unavailable/);
  expect(jest.mocked(releaseNormalizedImageSource).mock.calls).toEqual([["normalized"], [original]]);
});

test("successful local review retains only the crop until released", async () => {
  jest.mocked(picker.launchImageLibraryAsync).mockResolvedValueOnce(asset(original));
  jest.mocked(normalizeImageSourceToJpeg).mockResolvedValueOnce("normalized").mockResolvedValueOnce("crop");
  jest.mocked(recognizePrivateReceiptImage).mockResolvedValueOnce({
    engine: "mlkit-latin-bundled", imageWidth: 1500, imageHeight: 2000, rotationDegrees: 0,
    coordinateSystem: "mlkit-image-pixels", lines: ["je 100 g", "Protein 3 g"].map((text, i) => ({
      id: String(i), text, elements: [], corners: null, confidence: 0.9,
      bounds: { left: 100, top: 100 + i * 100, right: 900, bottom: 150 + i * 100 },
    })),
  });
  const result = await capturePackagePanel("gallery");
  expect(normalizeImageSourceToJpeg).toHaveBeenNthCalledWith(1, original, { resize: { height: 2000 } });
  expect(normalizeImageSourceToJpeg).toHaveBeenNthCalledWith(2, "normalized", {
    crop: { originX: 0, originY: 88, width: 1500, height: 174 },
  });
  expect(jest.mocked(releaseNormalizedImageSource).mock.calls).toEqual([["normalized"], [original]]);
  result!.release();
  expect(releaseNormalizedImageSource).toHaveBeenLastCalledWith("crop");
});
