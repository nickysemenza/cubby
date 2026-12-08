// Range-aware display helpers for amounts that carry a min–max upper bound.
// A point value, a degenerate equal range, or a spread that is immaterial at
// display precision (both ends format to the same text) never renders "X–X".

const RANGE_DASH = "–";

/** Generic numeric range with a caller-supplied formatter (kcal, grams, …). */
export const formatNumberRange = (
  lower: number,
  upper: number | undefined,
  fmt: (n: number) => string,
): string => {
  const lowerText = fmt(lower);
  if (upper == null || upper <= lower) return lowerText;
  const upperText = fmt(upper);
  return upperText === lowerText
    ? lowerText
    : `${lowerText}${RANGE_DASH}${upperText}`;
};
