// The public request schemas normalize input and may strip unknown fields.
// Durable commands must never silently discard part of a persisted request.
export function retainsInputFields(input: unknown, parsed: unknown): boolean {
  if (Array.isArray(input)) {
    return Array.isArray(parsed) && input.length === parsed.length
      && input.every((item, index) => retainsInputFields(item, parsed[index]));
  }
  if (input === null || typeof input !== "object") return true;
  if (parsed === null || typeof parsed !== "object") return false;
  const fields = parsed as Record<string, unknown>;
  return Object.entries(input).every(([key, value]) => value === undefined
    || (Object.hasOwn(fields, key) && retainsInputFields(value, fields[key])));
}
