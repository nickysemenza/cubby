const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

/** A run of ASCII digits whose length is within `[min, max]`, exactly. */
function digits(text: string, min: number, max: number): bigint | null {
  if (text.length < min || text.length > max || !/^[0-9]+$/u.test(text))
    return null;
  return BigInt(text);
}

/**
 * Signed whole cents of one printed USD amount, or `NaN`.
 *
 * The text is a single token, apart from surrounding whitespace:
 * `$1,234.56`, `$0.99`, `-$5.99` or `$-5.99`. The dollar sign and exactly two
 * decimals are required. The dollars are written either without separators or
 * with every thousands separator in place. Anything else is refused rather
 * than guessed at: a bare number, a second sign, parentheses, a currency code,
 * a range, or an amount too large to hold as an exact integer.
 */
export function parsePrintedUsd(text: string): number {
  let token = text.trim();
  const leading = token.startsWith("-");
  if (leading) token = token.slice(1);
  if (!token.startsWith("$")) return NaN;
  token = token.slice(1);
  const trailing = token.startsWith("-");
  if (trailing) token = token.slice(1);
  if (leading && trailing) return NaN;
  const point = token.indexOf(".");
  if (point < 0) return NaN;
  const [head, ...groups] = token.slice(0, point).split(",");
  let dollars = digits(head!, 1, groups.length ? 3 : Infinity);
  for (const group of groups) {
    const value = digits(group, 3, 3);
    if (dollars === null || value === null) return NaN;
    dollars = dollars * 1000n + value;
  }
  const cents = digits(token.slice(point + 1), 2, 2);
  if (dollars === null || cents === null) return NaN;
  const amount = dollars * 100n + cents;
  if (amount > MAX_SAFE_CENTS) return NaN;
  // `0n` has no sign, so `-$0.00` is 0, never −0.
  return Number(leading || trailing ? -amount : amount);
}
