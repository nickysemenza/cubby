// food-cli / the WASM extractor pass the .epub / .pdf filename as `source`;
// turn it into a clean, editable book label that stays stable across re-imports.
export const deriveBookName = (source: string): string => {
  const base = source.split(/[/\\]/).pop() ?? source;
  return base.replace(/\.(epub|pdf|json|cookbook)$/i, "");
};

/** `~3–7 min`, the shape an estimate range reads best in. */
export const formatMinuteRange = (lowMs: number, highMs: number): string => {
  const low = Math.max(1, Math.round(lowMs / 60_000));
  const high = Math.max(low, Math.round(highMs / 60_000));
  return low === high ? `~${low} min` : `~${low}–${high} min`;
};
