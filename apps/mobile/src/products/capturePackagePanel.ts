import { Directory, File, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { recognizePrivateReceiptImage } from "../../modules/receipt-ocr";
import { normalizeImageSourceToJpeg, releaseNormalizedImageSource } from "../media/imageSource";
import { readPackagePanel, type PackagePanel } from "./packagePanel";

export async function capturePackagePanel(source: "camera" | "gallery"): Promise<PackagePanel | null> {
  if (source === "camera" && !(await ImagePicker.requestCameraPermissionsAsync()).granted) {
    throw new Error("Camera permission is off. Choose an image or enter the values manually.");
  }
  const pick = source === "camera" ? ImagePicker.launchCameraAsync : ImagePicker.launchImageLibraryAsync;
  const result = await pick({ mediaTypes: ["images"], quality: 1 });
  if (result.canceled) return null;
  const asset = result.assets[0];
  if (!asset) return null;
  const file = new File(asset.uri);
  // Only release the Android picker's private copy, never a gallery original.
  if (file.parentDirectory.uri !== new Directory(Paths.cache, "ImagePicker").uri) {
    throw new Error("No private image copy was available. Try taking a photo.");
  }
  let normalized: string | undefined;
  try {
    if (asset.width <= 0 || asset.height <= 0 || asset.width * asset.height > 16_000_000 || file.size > 25 * 1024 * 1024) {
      throw new Error("Choose a smaller, readable panel photo.");
    }
    const resize = Math.max(asset.width, asset.height) > 2000
      ? asset.width > asset.height ? { width: 2000 } : { height: 2000 } : undefined;
    normalized = await normalizeImageSourceToJpeg(file.uri, { resize });
    const panel = readPackagePanel(await recognizePrivateReceiptImage(normalized));
    if (!panel) throw new Error("Include a clear per 100 g heading. Try framing just that column and the nutrient names, or enter values manually.");
    const uri = await normalizeImageSourceToJpeg(normalized, { crop: panel.crop });
    return { ...panel, uri, release: () => releaseNormalizedImageSource(uri) };
  } finally {
    if (normalized) releaseNormalizedImageSource(normalized);
    releaseNormalizedImageSource(file.uri);
  }
}
