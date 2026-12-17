/** Render an instant in the device's local calendar and clock. */
export function localPurchaseDateTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Convert a local calendar time to a transportable instant, rejecting nonexistent times. */
export function parseLocalPurchaseDateTime(input: string): string | undefined {
  const value = input.trim();
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) return undefined;
  const date = new Date(value.replace(" ", "T"));
  return Number.isFinite(date.getTime()) && localPurchaseDateTime(date) === value ? date.toISOString() : undefined;
}
