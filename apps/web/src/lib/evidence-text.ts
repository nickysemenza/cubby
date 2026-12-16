/** Compare copied evidence across line breaks, table cells and typographic spacing. */
export function normalizeEvidenceText(
  value: string,
  options: { ignoreBrandMarks?: boolean } = {},
): string {
  const text = options.ignoreBrandMarks ? value.replace(/[®™℠]/gu, "") : value;
  return text.replace(/\s+/gu, " ").trim();
}
