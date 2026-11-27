import { normalizeImageSourceToJpeg, releaseNormalizedImageSource } from "../media/imageSource";

export interface PreparedStocktakeObservationImage {
  uri: string;
  originalName: string;
  contentType: "image/jpeg";
  release(): void;
}

function jpegFileName(originalName: string): string {
  const trimmed = originalName.trim();
  if (!trimmed) return "stocktake-observation.jpg";
  return /\.[A-Za-z0-9]{1,8}$/.test(trimmed)
    ? trimmed.replace(/\.[A-Za-z0-9]{1,8}$/, ".jpg")
    : `${trimmed}.jpg`;
}

export async function prepareStocktakeObservationImage(source: {
  uri: string;
  originalName: string;
}): Promise<PreparedStocktakeObservationImage> {
  const uri = await normalizeImageSourceToJpeg(source.uri);
  return {
    uri,
    originalName: jpegFileName(source.originalName),
    contentType: "image/jpeg",
    release: () => releaseNormalizedImageSource(uri),
  };
}
