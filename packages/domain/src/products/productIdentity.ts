import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export function normalizeProductAliasLabel(value: string): string {
  return value
    .replace(/[Ää]/g, "ae")
    .replace(/[Öö]/g, "oe")
    .replace(/[Üü]/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/ẞ/g, "SS")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeRetailerScope(value: string): string {
  const normalized = normalizeProductAliasLabel(value);
  if (normalized === "e center" || normalized.startsWith("e center ")) return "e center";
  if (normalized === "kaufland" || normalized.startsWith("kaufland ")) return "kaufland";
  if (normalized === "edeka" || normalized.startsWith("edeka ")) return "edeka";
  return normalized;
}

// The OCR fallback is shared by unrelated shops. It cannot identify a
// retailer for learned matches, history, suggestions or rejections.
export function productAliasScope(storeName: string) {
  const scope = normalizeRetailerScope(storeName);
  return scope === "unknown store" ? "" : scope;
}

export function provisionalProductId(storeName: string, rawLabel: string): string {
  const scope = normalizeRetailerScope(storeName);
  const label = normalizeProductAliasLabel(rawLabel);
  const digest = sha256(utf8ToBytes(`${scope}\0${label}`));
  return `ocr:${bytesToHex(digest).slice(0, 20)}`;
}
