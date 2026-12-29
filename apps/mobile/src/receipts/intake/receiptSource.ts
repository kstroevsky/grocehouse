import { receiptOriginalDigest } from "@groceries/contracts";
import { MISSING_RECEIPT_SOURCE_URI } from "../../localDb/receiptSessionSource";
import { Alert } from "react-native";
import { Directory, File, Paths } from "expo-file-system";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { ReceiptIntakeStatus } from "../../api";
import { normalizeImageSourceToJpeg, releaseNormalizedImageSource } from "../../media/imageSource";
import {
  detectReceiptImageFormat,
  jpegReceiptFileName,
  receiptImageUploadDecision,
  type ReceiptImageContentType,
} from "./receiptImageFormat";

export interface PreparedReceiptImageUpload {
  uri: string;
  originalName: string;
  contentType: ReceiptImageContentType;
  release(): void;
}

/** Hash the retained private bytes without loading a 25 MiB receipt into JS memory. */
export function digestRetainedReceiptSource(uri: string): { sha256: string; sizeBytes: number; contentType: ReceiptImageContentType } {
  const file = new File(uri);
  if (!file.exists || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 25 * 1024 * 1024) {
    throw new Error("Retained receipt image is missing or exceeds the upload limit");
  }
  const sizeBytes = file.size;
  const handle = file.open();
  const digest = sha256.create();
  try {
    const format = detectReceiptImageFormat(handle.readBytes(Math.min(32, sizeBytes)));
    if (format !== "jpeg" && format !== "png") throw new Error("Local receipt analysis requires a JPEG or PNG image.");
    handle.offset = 0;
    let remaining = sizeBytes;
    while (remaining > 0) {
      const chunk = handle.readBytes(Math.min(512 * 1024, remaining));
      if (chunk.length === 0 || chunk.length > remaining) throw new Error("Retained receipt image was truncated");
      digest.update(chunk);
      remaining -= chunk.length;
    }
    if (file.size !== sizeBytes) throw new Error("Receipt image changed during hashing");
    return { sha256: bytesToHex(digest.digest()), sizeBytes, contentType: format === "png" ? "image/png" : "image/jpeg" };
  } finally {
    handle.close();
  }
}

function safeExtension(name: string, uri: string): string {
  const candidate = name.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? uri.match(/\.[A-Za-z0-9]{1,8}(?:\?|$)/)?.[0];
  return candidate?.toLowerCase() ?? ".jpg";
}

function receiptSourceDirectory(): Directory {
  return new Directory(Paths.document, "receipt-sources");
}

function receiptImageHeader(uri: string): Uint8Array {
  try {
    const handle = new File(uri).open();
    try {
      return handle.readBytes(64);
    } finally {
      handle.close();
    }
  } catch {
    // Older queued uploads may still use URIs that fetch can consume but File cannot inspect.
    return new Uint8Array();
  }
}

type ReceiptOriginal = { uri: string; sha256: string };

function askToKeepOriginal(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    Alert.alert("Keep the HEIC original?", "The JPEG copy is used for reading the receipt. Keeping both also shares the original, including any location metadata, with your household and its backups.", [
      { text: "Cancel", style: "cancel", onPress: () => reject(new Error("Receipt selection cancelled.")) },
      { text: "JPEG only", onPress: () => resolve(false) },
      { text: "Keep both", onPress: () => resolve(true) },
    ], { cancelable: false });
  });
}

export async function normalizeReceiptImageSource(source: {
  uri: string;
  originalName: string;
}, preserveSupportedBytes?: boolean): Promise<{ uri: string; originalName: string; original?: ReceiptOriginal }> {
  // Package photos and legacy upload preparation omit this argument.
  const format = preserveSupportedBytes === undefined ? undefined : detectReceiptImageFormat(receiptImageHeader(source.uri));
  if (preserveSupportedBytes && (format === "jpeg" || format === "png")) {
    const privateRoot = receiptSourceDirectory().uri.replace(/\/$/, "") + "/";
    const digest = source.uri.startsWith(privateRoot) && receiptOriginalDigest(source.uri);
    return digest ? { ...source, original: { uri: source.uri + ".heic", sha256: digest } } : source;
  }
  // Bind the picker bytes before asynchronous conversion, then verify the private copy.
  const original = format === "heic" && await askToKeepOriginal()
    ? { uri: source.uri, sha256: originalDigest(new File(source.uri)) } : undefined;
  return {
    uri: await normalizeImageSourceToJpeg(source.uri),
    originalName: jpegReceiptFileName(source.originalName),
    ...(original ? { original } : {}),
  };
}

export function releaseNormalizedReceiptImageSource(uri: string): void {
  releaseNormalizedImageSource(uri);
}

export async function prepareReceiptImageUpload(source: {
  uri: string;
  originalName: string;
}): Promise<PreparedReceiptImageUpload> {
  const decision = receiptImageUploadDecision(receiptImageHeader(source.uri), source.originalName);
  if (!decision.normalizeToJpeg) {
    return {
      ...source,
      contentType: decision.contentType,
      release: () => undefined,
    };
  }
  const normalized = await normalizeReceiptImageSource(source);
  return {
    ...normalized,
    contentType: decision.contentType,
    release: () => releaseNormalizedReceiptImageSource(normalized.uri),
  };
}

function originalDigest(file: File): string {
  const size = file.size;
  if (!file.exists || !Number.isSafeInteger(size) || size <= 0 || size > 25 * 1024 * 1024) {
    throw new Error("HEIC original unavailable or too large.");
  }
  const handle = file.open();
  const digest = sha256.create();
  try {
    let remaining = size;
    while (remaining > 0) {
      const chunk = handle.readBytes(Math.min(remaining, 512 * 1024));
      if (!chunk.length) throw new Error("The HEIC original is incomplete.");
      digest.update(chunk);
      remaining -= chunk.length;
    }
    if (file.size !== size) throw new Error("HEIC original changed during hashing.");
    return bytesToHex(digest.digest());
  } finally {
    handle.close();
  }
}

export function retainReceiptSource(source: { uri: string; name: string; original?: ReceiptOriginal }): { uri: string; name: string } {
  const directory = receiptSourceDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const original = source.original ? new File(source.original.uri) : undefined;
  const digest = source.original?.sha256;
  const expected = receiptOriginalDigest(source.uri);
  if (expected && expected !== digest) {
    throw new Error("The saved HEIC original has changed.");
  }
  const suffix = digest ? `.heic-${digest}.jpg` : safeExtension(source.name, source.uri);
  const retainedName = `receipt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}${suffix}`;
  const retained = new File(directory, retainedName);
  const input = new File(source.uri);
  const size = input.size;
  const companion = original && new File(retained.uri + ".heic");
  if (retained.exists || companion?.exists) throw new Error("Receipt copy already exists. Please try again.");
  if (original && original.size + size > 25 * 1024 * 1024) {
    throw new Error("Both files exceed 25 MiB. Select the receipt again and choose JPEG only.");
  }
  try {
    input.copy(retained);
    if (!retained.exists || !retained.size || (size > 0 && retained.size !== size)) {
      throw new Error("Receipt image could not be copied completely.");
    }
    if (original && companion) {
      original.copy(companion);
      if (originalDigest(companion) !== digest) throw new Error("The original changed during copying.");
    }
    return { uri: retained.uri, name: source.name };
  } catch (error) {
    releaseReceiptSource(retained.uri);
    throw error;
  }
}

export function materializeTransferredReceiptSource(source: {
  original?: { uri: string; sha256: string; sizeBytes: number };
  operationId: string;
  sha256: string;
  originalName: string;
  sizeBytes: number;
  sourceUri: string;
}): { uri: string; name: string; created: boolean } {
  const directory = receiptSourceDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const suffix = source.original ? `.heic-${source.original.sha256}.jpg` : safeExtension(source.originalName, "");
  const retained = new File(directory, `transfer-${encodeURIComponent(source.operationId)}-${source.sha256}${suffix}`);
  const original = source.original;
  const companion = original && new File(retained.uri + ".heic");
  const existing = retainedFileMatchesDigest(retained, source.sha256, source.sizeBytes);
  const paired = original && companion && retainedFileMatchesDigest(companion, original.sha256, original.sizeBytes);
  if (existing && (!original || paired)) return { uri: retained.uri, name: source.originalName, created: false };
  const incoming = new File(source.sourceUri);
  if (!incoming.exists || incoming.size !== source.sizeBytes) throw new Error("Transferred receipt source has an invalid size");
  try {
    if (!existing) {
      if (retained.exists) retained.delete();
      incoming.move(retained);
      if (!retainedFileMatchesDigest(retained, source.sha256, source.sizeBytes)) {
        throw new Error("Transferred receipt source failed integrity validation");
      }
    }
    if (original && companion && !paired) {
      if (companion.exists) companion.delete();
      new File(original.uri).move(companion);
      if (!retainedFileMatchesDigest(companion, original.sha256, original.sizeBytes)) {
        throw new Error("Transferred HEIC original failed integrity validation");
      }
    }
    return { uri: retained.uri, name: source.originalName, created: !existing && !paired };
  } catch (error) {
    if (!existing && retained.exists) retained.delete();
    if (!paired && companion?.exists) companion.delete();
    throw error;
  }
}

export function findTransferredReceiptSource(source: {
  operationId: string;
  sha256: string;
  originalName: string;
  sizeBytes: number;
}): { uri: string; name: string } | null {
  const retained = new File(
    receiptSourceDirectory(),
    `transfer-${encodeURIComponent(source.operationId)}-${source.sha256}${safeExtension(source.originalName, "")}`,
  );
  return retainedFileMatchesDigest(retained, source.sha256, source.sizeBytes)
    ? { uri: retained.uri, name: source.originalName }
    : null;
}

function retainedFileMatchesDigest(file: File, expectedSha256: string, expectedSizeBytes: number): boolean {
  if (!file.exists || file.size !== expectedSizeBytes || expectedSizeBytes <= 0) return false;
  try {
    const handle = file.open();
    const digest = sha256.create();
    try {
      handle.offset = 0;
      let offset = 0;
      while (offset < expectedSizeBytes) {
        const chunk = handle.readBytes(Math.min(512 * 1024, expectedSizeBytes - offset));
        if (!chunk.length || chunk.length > expectedSizeBytes - offset) return false;
        digest.update(chunk);
        offset += chunk.length;
      }
      return file.size === expectedSizeBytes && bytesToHex(digest.digest()) === expectedSha256;
    } finally {
      handle.close();
    }
  } catch {
    return false;
  }
}

export function releaseReceiptSource(uri: string): void {
  const directory = receiptSourceDirectory();
  if (!uri.startsWith(directory.uri)) return;
  if (receiptOriginalDigest(uri)) releaseReceiptSource(uri + ".heic");
  try {
    const retained = new File(uri);
    if (retained.exists) retained.delete();
  } catch {
    // The session was never persisted. A leftover local copy can be cleaned up later.
  }
}

export function matchesAcceptedReceiptSource(uri: string, source: ReceiptIntakeStatus["source"]): boolean {
  if (!source || !/^[a-f0-9]{64}$/.test(source.sha256) || !Number.isSafeInteger(source.sizeBytes) || !source.sizeBytes || source.sizeBytes < 0) return false;
  try {
    const file = new File(uri);
    if (!file.exists || file.size !== source.sizeBytes) return false;
    const digest = sha256.create();
    const handle = file.open();
    try {
      let remaining = source.sizeBytes;
      while (remaining > 0) {
        const bytes = handle.readBytes(Math.min(512 * 1024, remaining));
        if (!bytes.length || bytes.length > remaining) return false;
        digest.update(bytes);
        remaining -= bytes.length;
      }
      return file.size === source.sizeBytes && bytesToHex(digest.digest()) === source.sha256;
    } finally {
      handle.close();
    }
  } catch {
    return false;
  }
}

export function retainedReceiptSourceAvailable(uri: string): boolean {
  if (uri === MISSING_RECEIPT_SOURCE_URI) return false;
  const directory = receiptSourceDirectory();
  if (!uri.startsWith(directory.uri)) return true;
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}
