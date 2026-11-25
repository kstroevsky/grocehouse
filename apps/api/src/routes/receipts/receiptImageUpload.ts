const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type ReceiptImageValidationResult = "valid" | "unsupported_type" | "content_mismatch";

export function validateReceiptImageUpload(
  contentType: string,
  buffer: Buffer,
): ReceiptImageValidationResult {
  switch (contentType.trim().toLowerCase()) {
    case "image/png":
      return buffer.subarray(0, pngSignature.length).equals(pngSignature)
        ? "valid"
        : "content_mismatch";
    case "image/jpeg":
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
        ? "valid"
        : "content_mismatch";
    default:
      return "unsupported_type";
  }
}
