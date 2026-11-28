import { normalizeImageSourceToJpeg, releaseNormalizedImageSource } from "../media/imageSource";

const STOCKTAKE_ANALYSIS_MAX_IMAGE_DIMENSION = 1024;
const STOCKTAKE_ANALYSIS_JPEG_COMPRESSION = 0.9;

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

function stocktakeObservationResize(source: {
  width?: number | null;
  height?: number | null;
}): { width?: number; height?: number } | undefined {
  const width = source.width;
  const height = source.height;
  if (
    typeof width !== "number"
    || typeof height !== "number"
    || !Number.isFinite(width)
    || !Number.isFinite(height)
    || width <= 0
    || height <= 0
    || Math.max(width, height) <= STOCKTAKE_ANALYSIS_MAX_IMAGE_DIMENSION
  ) {
    return undefined;
  }
  return width >= height
    ? { width: STOCKTAKE_ANALYSIS_MAX_IMAGE_DIMENSION }
    : { height: STOCKTAKE_ANALYSIS_MAX_IMAGE_DIMENSION };
}

export async function prepareStocktakeObservationImage(source: {
  uri: string;
  originalName: string;
  width?: number | null;
  height?: number | null;
}): Promise<PreparedStocktakeObservationImage> {
  const resize = stocktakeObservationResize(source);
  const uri = await normalizeImageSourceToJpeg(source.uri, {
    ...(resize ? { resize } : {}),
    compress: STOCKTAKE_ANALYSIS_JPEG_COMPRESSION,
  });
  return {
    uri,
    originalName: jpegFileName(source.originalName),
    contentType: "image/jpeg",
    release: () => releaseNormalizedImageSource(uri),
  };
}
