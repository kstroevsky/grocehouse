import { sha256 } from "@noble/hashes/sha2.js";
import type { AccessContext } from "./accessContext";
import { bytesToHex } from "@noble/hashes/utils.js";

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    const combined = (first << 16) | (second << 8) | third;
    output += BASE64_ALPHABET[(combined >>> 18) & 63];
    output += BASE64_ALPHABET[(combined >>> 12) & 63];
    output += index + 1 < bytes.length ? BASE64_ALPHABET[(combined >>> 6) & 63] : "=";
    output += index + 2 < bytes.length ? BASE64_ALPHABET[combined & 63] : "=";
  }
  return output;
}

export function base64ToBytes(value: string): Uint8Array {
  if (!value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error("Transfer chunk contains invalid base64");
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const bytes = new Uint8Array((value.length / 4) * 3 - padding);
  let outputIndex = 0;
  for (let index = 0; index < value.length; index += 4) {
    const first = BASE64_ALPHABET.indexOf(value[index]);
    const second = BASE64_ALPHABET.indexOf(value[index + 1]);
    const third = value[index + 2] === "=" ? 0 : BASE64_ALPHABET.indexOf(value[index + 2]);
    const fourth = value[index + 3] === "=" ? 0 : BASE64_ALPHABET.indexOf(value[index + 3]);
    if (first < 0 || second < 0 || third < 0 || fourth < 0) throw new Error("Transfer chunk contains invalid base64");
    const combined = (first << 18) | (second << 12) | (third << 6) | fourth;
    if (outputIndex < bytes.length) bytes[outputIndex++] = (combined >>> 16) & 255;
    if (outputIndex < bytes.length) bytes[outputIndex++] = (combined >>> 8) & 255;
    if (outputIndex < bytes.length) bytes[outputIndex++] = combined & 255;
  }
  if (bytesToBase64(bytes) !== value) throw new Error("Transfer chunk contains non-canonical base64");
  return bytes;
}

export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

export function createSha256Digest() {
  const digest = sha256.create();
  return {
    update(bytes: Uint8Array): void {
      digest.update(bytes);
    },
    hex(): string {
      return bytesToHex(digest.digest());
    },
  };
}

// The same operation and bytes can exist in several accounts on a shared phone.
// Keep filenames bounded even for long IDs and preserve the original outbox ID.
export function transferredMediaId(access: AccessContext, operationId: string): string {
  const identity = JSON.stringify([access.householdId, access.memberId, operationId]);
  return sha256Hex(new TextEncoder().encode(identity));
}
