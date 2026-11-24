export type ReceiptImageFormat = "jpeg" | "png" | "heic" | "unknown";
export type ReceiptImageContentType = "image/jpeg" | "image/png";

export interface ReceiptImageUploadDecision {
  contentType: ReceiptImageContentType;
  normalizeToJpeg: boolean;
}

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const heicBrands = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "heif"]);

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

export function detectReceiptImageFormat(bytes: Uint8Array): ReceiptImageFormat {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  if (
    bytes.length >= pngSignature.length
    && pngSignature.every((byte, index) => bytes[index] === byte)
  ) {
    return "png";
  }
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") {
    if (heicBrands.has(ascii(bytes, 8, 4))) return "heic";
    for (let offset = 16; offset + 4 <= bytes.length; offset += 4) {
      if (heicBrands.has(ascii(bytes, offset, 4))) return "heic";
    }
  }
  return "unknown";
}

export function jpegReceiptFileName(originalName: string): string {
  const trimmed = originalName.trim();
  if (!trimmed) return "receipt.jpg";
  return /\.[A-Za-z0-9]{1,8}$/.test(trimmed)
    ? trimmed.replace(/\.[A-Za-z0-9]{1,8}$/, ".jpg")
    : `${trimmed}.jpg`;
}

export function receiptImageUploadDecision(
  bytes: Uint8Array,
  originalName: string,
): ReceiptImageUploadDecision {
  const format = detectReceiptImageFormat(bytes);
  if (format === "png") return { contentType: "image/png", normalizeToJpeg: false };
  if (format === "jpeg") return { contentType: "image/jpeg", normalizeToJpeg: false };
  if (format === "heic") return { contentType: "image/jpeg", normalizeToJpeg: true };
  return {
    contentType: originalName.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg",
    normalizeToJpeg: false,
  };
}
