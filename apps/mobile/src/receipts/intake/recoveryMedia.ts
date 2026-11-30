import { Directory, File, Paths } from "expo-file-system";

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
  bytes: Uint8Array;
}): { uri: string; originalName: string } {
  const directory = recoveryMediaDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const retained = new File(
    directory,
    `transfer-${encodeURIComponent(source.operationId)}-${source.sha256}${safeExtension(source.originalName, "")}`,
  );
  try {
    retained.create({ overwrite: true });
    retained.write(source.bytes);
    if (retained.size !== source.bytes.length) throw new Error("Transferred recovery photo was not written completely");
    return { uri: retained.uri, originalName: source.originalName };
  } catch (error) {
    if (retained.exists) retained.delete();
    throw error;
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
