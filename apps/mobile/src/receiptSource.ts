import { Directory, File, Paths } from "expo-file-system";

function safeExtension(name: string, uri: string): string {
  const candidate = name.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? uri.match(/\.[A-Za-z0-9]{1,8}(?:\?|$)/)?.[0];
  return candidate?.toLowerCase() ?? ".jpg";
}

export function retainReceiptSource(source: { uri: string; name: string }): { uri: string; name: string } {
  const directory = new Directory(Paths.document, "receipt-sources");
  directory.create({ idempotent: true, intermediates: true });
  const retainedName = `receipt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}${safeExtension(source.name, source.uri)}`;
  const retained = new File(directory, retainedName);
  new File(source.uri).copy(retained);
  return { uri: retained.uri, name: source.name };
}
