import { Directory, File, Paths } from "expo-file-system";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

function safeExtension(name: string, uri: string): string {
  const candidate = name.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? uri.match(/\.[A-Za-z0-9]{1,8}(?:\?|$)/)?.[0];
  return candidate?.toLowerCase() ?? ".jpg";
}

function recoveryMediaDirectory(): Directory {
  return new Directory(Paths.document, "receipt-recovery-media");
}

export function retainRecoveryPhotoSource(
  source: { uri: string; originalName: string },
  photoId: string,
): { uri: string; originalName: string } {
  const directory = recoveryMediaDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const retained = new File(directory, `${photoId}${safeExtension(source.originalName, source.uri)}`);
  new File(source.uri).copy(retained);
  return { uri: retained.uri, originalName: source.originalName };
}

export function materializeTransferredRecoveryPhotoSource(source: {
  operationId: string;
  sha256: string;
  originalName: string;
  sizeBytes: number;
  sourceUri: string;
}): { uri: string; originalName: string; created: boolean } {
  const directory = recoveryMediaDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const retained = new File(
    directory,
    `transfer-${encodeURIComponent(source.operationId)}-${source.sha256}${safeExtension(source.originalName, "")}`,
  );
  if (retainedFileMatchesDigest(retained, source.sha256, source.sizeBytes)) {
    return { uri: retained.uri, originalName: source.originalName, created: false };
  }
  const incoming = new File(source.sourceUri);
  if (!incoming.exists || incoming.size !== source.sizeBytes) {
    throw new Error("Transferred recovery photo has an invalid size");
  }
  try {
    if (retained.exists) retained.delete();
    incoming.move(retained);
    if (!retainedFileMatchesDigest(retained, source.sha256, source.sizeBytes)) {
      throw new Error("Transferred recovery photo failed integrity validation");
    }
    return { uri: retained.uri, originalName: source.originalName, created: true };
  } catch (error) {
    if (retained.exists) retained.delete();
    throw error;
  }
}

export function findTransferredRecoveryPhotoSource(source: {
  operationId: string;
  sha256: string;
  originalName: string;
  sizeBytes: number;
}): { uri: string; originalName: string } | null {
  const retained = new File(
    recoveryMediaDirectory(),
    `transfer-${encodeURIComponent(source.operationId)}-${source.sha256}${safeExtension(source.originalName, "")}`,
  );
  return retainedFileMatchesDigest(retained, source.sha256, source.sizeBytes)
    ? { uri: retained.uri, originalName: source.originalName }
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

export function releaseRecoveryPhotoSource(uri: string): void {
  const directory = recoveryMediaDirectory();
  if (!uri.startsWith(directory.uri)) return;
  try {
    const retained = new File(uri);
    if (retained.exists) retained.delete();
  } catch {
    // Server retention has already succeeded. A leftover local copy is safe to clean up later.
  }
}

export function retainedRecoveryPhotoSourceAvailable(uri: string): boolean {
  const directory = recoveryMediaDirectory();
  if (!uri.startsWith(directory.uri)) return true;
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}
