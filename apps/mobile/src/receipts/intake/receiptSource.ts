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

export async function normalizeReceiptImageSource(source: {
  uri: string;
  originalName: string;
}, preserveSupportedBytes = false): Promise<{ uri: string; originalName: string }> {
  if (preserveSupportedBytes) {
    const format = detectReceiptImageFormat(receiptImageHeader(source.uri));
    if (format === "jpeg" || format === "png") return source;
  }
  return {
    uri: await normalizeImageSourceToJpeg(source.uri),
    originalName: jpegReceiptFileName(source.originalName),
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

export function retainReceiptSource(source: { uri: string; name: string }): { uri: string; name: string } {
  const directory = receiptSourceDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const retainedName = `receipt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}${safeExtension(source.name, source.uri)}`;
  const retained = new File(directory, retainedName);
  const input = new File(source.uri);
  const size = input.size;
  if (retained.exists) throw new Error("Receipt copy already exists. Please try again.");
  try {
    input.copy(retained);
    if (!retained.exists || !retained.size || (size > 0 && retained.size !== size)) {
      throw new Error("Receipt image could not be copied completely.");
    }
    return { uri: retained.uri, name: source.name };
  } catch (error) {
    releaseReceiptSource(retained.uri);
    throw error;
  }
}

export function materializeTransferredReceiptSource(source: {
  operationId: string;
  sha256: string;
  originalName: string;
  sizeBytes: number;
  sourceUri: string;
}): { uri: string; name: string; created: boolean } {
  const directory = receiptSourceDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const retained = new File(
    directory,
    `transfer-${encodeURIComponent(source.operationId)}-${source.sha256}${safeExtension(source.originalName, "")}`,
  );
  if (retainedFileMatchesDigest(retained, source.sha256, source.sizeBytes)) {
    return { uri: retained.uri, name: source.originalName, created: false };
  }
  const incoming = new File(source.sourceUri);
  if (!incoming.exists || incoming.size !== source.sizeBytes) {
    throw new Error("Transferred receipt source has an invalid size");
  }
  try {
    if (retained.exists) retained.delete();
    incoming.move(retained);
    if (!retainedFileMatchesDigest(retained, source.sha256, source.sizeBytes)) {
      throw new Error("Transferred receipt source failed integrity validation");
    }
    return { uri: retained.uri, name: source.originalName, created: true };
  } catch (error) {
    if (retained.exists) retained.delete();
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
  const directory = receiptSourceDirectory();
  if (!uri.startsWith(directory.uri)) return true;
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}
