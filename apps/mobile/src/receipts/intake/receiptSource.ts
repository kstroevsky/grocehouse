import { Directory, File, Paths } from "expo-file-system";

function safeExtension(name: string, uri: string): string {
  const candidate = name.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? uri.match(/\.[A-Za-z0-9]{1,8}(?:\?|$)/)?.[0];
  return candidate?.toLowerCase() ?? ".jpg";
}

function receiptSourceDirectory(): Directory {
  return new Directory(Paths.document, "receipt-sources");
}

export function retainReceiptSource(source: { uri: string; name: string }): { uri: string; name: string } {
  const directory = receiptSourceDirectory();
  directory.create({ idempotent: true, intermediates: true });
  const retainedName = `receipt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}${safeExtension(source.name, source.uri)}`;
  const retained = new File(directory, retainedName);
  new File(source.uri).copy(retained);
  return { uri: retained.uri, name: source.name };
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

export function retainedReceiptSourceAvailable(uri: string): boolean {
  const directory = receiptSourceDirectory();
  if (!uri.startsWith(directory.uri)) return true;
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}
