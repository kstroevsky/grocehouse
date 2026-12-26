import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

export interface NormalizeImageSourceToJpegOptions {
  resize?: { width?: number | null; height?: number | null };
  compress?: number;
  crop?: { originX: number; originY: number; width: number; height: number };
}

export async function normalizeImageSourceToJpeg(
  uri: string,
  options: NormalizeImageSourceToJpegOptions = {},
): Promise<string> {
  const context = ImageManipulator.manipulate(uri);
  try {
    if (options.crop) context.crop(options.crop);
    if (options.resize) context.resize(options.resize);
    const image = await context.renderAsync();
    try {
      const normalized = await image.saveAsync({
        compress: options.compress ?? 1,
        format: SaveFormat.JPEG,
      });
      return normalized.uri;
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}

export function releaseNormalizedImageSource(uri: string): void {
  try {
    const normalized = new File(uri);
    if (normalized.exists) normalized.delete();
  } catch {
    // The normalized copy is temporary. Cleanup can be retried by the OS cache lifecycle.
  }
}
