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

// Keep the label and paired charge visible together, even on a tilted
// receipt. The boxes already use display coordinates, with y from the top.
export function receiptPriceLayout(
  image: { width: number; height: number },
  label: RecoveryCropRegion,
  price: RecoveryCropRegion,
  width: number,
  weightRegion?: RecoveryCropRegion,
) {
  const boxes = weightRegion ? [label, price, weightRegion] : [label, price];
  if (!boxes.every((box) => box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0
    && box.x + box.width <= 1.000001 && box.y + box.height <= 1.000001)) return;
  const left = Math.min(...boxes.map(box => box.x));
  const top = Math.min(...boxes.map(box => box.y));
  const right = Math.max(...boxes.map(box => box.x + box.width));
  const bottom = Math.max(...boxes.map(box => box.y + box.height));
  const pad = Math.max(label.height, price.height) * 0.6;
  const horizontal = pad * image.height / image.width;
  const crop = recoveryCropLayout(image, {
    x: left - horizontal, y: top - pad,
    width: right - left + 2 * horizontal, height: bottom - top + 2 * pad,
  }, { width, height: 158 });
  // Reject extreme zoom on malformed or tiny boxes.
  if (!crop || crop.imageWidth > 2400 || crop.imageHeight > 3600) return;
  const highlight = {
    left: crop.imageLeft + price.x * crop.imageWidth - 3,
    top: crop.imageTop + price.y * crop.imageHeight - 3,
    width: price.width * crop.imageWidth + 6,
    height: price.height * crop.imageHeight + 6,
  };
  return { crop, highlight };
}

// Magnify the displayed pixels without requesting a larger full-receipt
// bitmap. Leave room around the digit box for a faint sign or clipped edge.
export function priceDetailLayout(crop: RecoveryCropLayout, price: RecoveryCropRegion, width: number) {
  const boxWidth = price.width * crop.imageWidth;
  const boxHeight = price.height * crop.imageHeight;
  const scale = Math.min(5, width / (boxWidth + boxHeight), 132 / (boxHeight * 1.6));
  if (!Number.isFinite(scale) || scale < 1.25 || !(boxWidth > 0 && boxHeight > 0)) return;
  const viewportWidth = (boxWidth + boxHeight) * scale;
  const viewportHeight = boxHeight * 1.6 * scale;
  // React Native scales about the image center. Align the price center
  // with the viewport center while retaining the strip's decode dimensions.
  const centerX = (price.x + price.width / 2) * crop.imageWidth;
  const centerY = (price.y + price.height / 2) * crop.imageHeight;
  return {
    viewportWidth, viewportHeight, scale,
    left: viewportWidth / 2 - centerX * scale + crop.imageWidth * (scale - 1) / 2,
    top: viewportHeight / 2 - centerY * scale + crop.imageHeight * (scale - 1) / 2,
  };
}
