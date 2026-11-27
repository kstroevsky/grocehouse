import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";

export async function normalizeImageSourceToJpeg(uri: string): Promise<string> {
  const context = ImageManipulator.manipulate(uri);
  try {
    const image = await context.renderAsync();
    try {
      const normalized = await image.saveAsync({ compress: 1, format: SaveFormat.JPEG });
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
