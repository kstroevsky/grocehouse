/** Parse entered euros exactly. Only individual adjustments may be signed. */
export function parseEuroMinorInput(value: string, allowNegative = false): number | undefined {
  const match = /^(-?)(\d+)(?:[.,](\d{1,2}))?$/.exec(value.trim());
  if (!match || (match[1] && !allowNegative)) return undefined;
  const minor = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(minor)) return undefined;
  return match[1] && minor ? -minor : minor;
}
