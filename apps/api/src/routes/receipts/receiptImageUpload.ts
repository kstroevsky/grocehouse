export {
  validateImageUpload as validateReceiptImageUpload,
  type ImageValidationResult as ReceiptImageValidationResult,
} from "../../media/imageUpload.js";

const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");

export function hasReceiptImageEnd(contentType: string, bytes: Buffer): boolean {
  if (contentType === "image/png") return bytes.subarray(-pngEnd.length).equals(pngEnd);
  if (contentType !== "image/jpeg" || bytes.length < 5) return false;
  if (bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return true;

  // Samsung Extended Format can append data records and an index after
  // JPEG EOI. Only accept a contiguous index covering the entire tail.
  if (bytes.length < 8 || bytes.toString("latin1", bytes.length - 4) !== "SEFT") return false;
  const indexSize = bytes.readUInt32LE(bytes.length - 8);
  const index = bytes.length - 8 - indexSize;
  if (index < 5 || indexSize < 24 || bytes.toString("latin1", index, index + 4) !== "SEFH") return false;
  const count = bytes.readUInt32LE(index + 8);
  if (indexSize !== 12 + count * 12) return false;

  // Each record's offset is measured backwards from the index. Walk back
  // to the image boundary without searching inside embedded thumbnails.
  let end = index;
  for (let i = count - 1; i >= 0; i--) {
    const entry = index + 12 + i * 12;
    const start = index - bytes.readUInt32LE(entry + 4);
    const length = bytes.readUInt32LE(entry + 8);
    if (start < 5 || length < 8 || start + length !== end) return false;
    if (bytes.readUInt32LE(start) !== bytes.readUInt32LE(entry)
      || bytes.readUInt32LE(start + 4) > length - 8) return false;
    end = start;
  }
  return bytes.readUInt16BE(end - 2) === 0xffd9;
}
