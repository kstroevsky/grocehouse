export interface RecoveryCropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RecoveryCropLayout {
  viewportWidth: number;
  viewportHeight: number;
  imageWidth: number;
  imageHeight: number;
  imageLeft: number;
  imageTop: number;
}

export function recoveryCropLayout(
  image: { width: number; height: number },
  region: RecoveryCropRegion,
  maxViewport: { width: number; height: number } = { width: 180, height: 120 },
): RecoveryCropLayout | undefined {
  const values = [
    image.width,
    image.height,
    region.x,
    region.y,
    region.width,
    region.height,
    maxViewport.width,
    maxViewport.height,
  ];
  if (!values.every(Number.isFinite)) return undefined;
  if (
    image.width <= 0
    || image.height <= 0
    || region.width <= 0
    || region.height <= 0
    || maxViewport.width <= 0
    || maxViewport.height <= 0
  ) return undefined;

  const left = Math.min(Math.max(region.x, 0), 1) * image.width;
  const top = Math.min(Math.max(region.y, 0), 1) * image.height;
  const right = Math.min(Math.max(region.x + region.width, 0), 1) * image.width;
  const bottom = Math.min(Math.max(region.y + region.height, 0), 1) * image.height;
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return undefined;

  const scale = Math.min(maxViewport.width / width, maxViewport.height / height);
  return {
    viewportWidth: width * scale,
    viewportHeight: height * scale,
    imageWidth: image.width * scale,
    imageHeight: image.height * scale,
    imageLeft: -left * scale,
    imageTop: -top * scale,
  };
}
