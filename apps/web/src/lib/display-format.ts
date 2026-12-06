/**
 * Shared empty-value wording; declared labels preserve their meaning. Mirrors
 * recipebridge `format_text` (shared with native) without loading the WASM:
 * nonempty text (including `0` and `No`) is evidence, otherwise the declared
 * label, otherwise `—` in a list or `Not recorded` in detail.
 */
export function formatText(
  value: string | null | undefined,
  emptyLabel?: string,
  detail = false,
): string {
  if (value) return value;
  return emptyLabel ?? (detail ? "Not recorded" : "—");
}
