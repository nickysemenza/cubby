// Pure number formatters, kept free of UI dependencies so chart theme modules
// can import them. Currency, count, and currency-range text mirror recipebridge
// `display_format.rs` (shared with native) in plain TypeScript so the shell
// never loads the recipebridge WASM just to print a dollar amount;
// `number-format.unit.test.ts` pins each against the real WASM.

// `Intl.NumberFormat` is expensive to construct — one shared instance per
// distinct option set (record counts, usage tallies, token counts, currency,
// percent, compact notation) instead of a fresh formatter per render site.
// Keyed on exactly the options every formatter below varies: `style` and
// `notation` pick the family, `currency` only matters for `style: "currency"`,
// and the fraction-digit bounds tune precision within a family.
interface CachedNumberFormatOptions {
  style?: "decimal" | "currency" | "percent";
  currency?: string;
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  notation?: "standard" | "compact";
  signDisplay?: "auto" | "exceptZero" | "always" | "never";
}
const numberFormatCache = new Map<string, Intl.NumberFormat>();

function cachedNumberFormat(
  options: CachedNumberFormatOptions,
): Intl.NumberFormat {
  const key = [
    options.style ?? "",
    options.currency ?? "",
    options.minimumFractionDigits ?? "",
    options.maximumFractionDigits ?? "",
    options.notation ?? "",
    options.signDisplay ?? "",
  ].join("|");
  let formatter = numberFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-US", options);
    numberFormatCache.set(key, formatter);
  }
  return formatter;
}

/** Typographic minus sign (U+2212) for negative display figures. */
export const MINUS = "\u2212";

const typographicMinus = (text: string): string => text.replaceAll("-", MINUS);

/** ISO 4217 minor-unit digits (USD 2, JPY 0) from the shared currency formatter. */
export const currencyMinorDigits = (currency: string): number =>
  cachedNumberFormat({ style: "currency", currency }).resolvedOptions()
    .maximumFractionDigits ?? 2;

/**
 * The shortest round-trip decimal of a finite, non-negative `value`, never in
 * exponent form — Rust's `f64` `Display`. JS `String(n)` picks the same digits
 * but switches to `1e+21` / `1e-7` notation at the extremes.
 */
function plainDecimal(value: number): string {
  const text = String(value);
  const exponentAt = text.indexOf("e");
  if (exponentAt === -1) return text;
  const [int = "", frac = ""] = text.slice(0, exponentAt).split(".");
  const digits = int + frac;
  const point = int.length + Number(text.slice(exponentAt + 1));
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return digits + "0".repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Thousands separators on a plain digit string (`1234567` -> `1,234,567`). */
const groupThousands = (int: string): string =>
  int.replace(/\B(?=(\d{3})+$)/g, ",");

const isAllZero = (digits: string): boolean => /^0*$/.test(digits);

/**
 * Round the shortest round-trip decimal of `abs` (what a person reads, so
 * `1.005` is `1.005` and rounds up) half away from zero to `max` places.
 * Returns the integer and fraction digit strings.
 */
function roundHalfAway(abs: number, max: number): [string, string] {
  const [int = "", frac = ""] = plainDecimal(abs).split(".");
  if (frac.length <= max) return [int, frac];
  const digits = Array.from(int + frac.slice(0, max), Number);
  if (frac[max]! >= "5") {
    let index = digits.length - 1;
    while (index >= 0 && digits[index] === 9) {
      digits[index] = 0;
      index -= 1;
    }
    if (index < 0) digits.unshift(1);
    else digits[index]! += 1;
  }
  const text = digits.join("");
  const split = text.length - max;
  return [text.slice(0, split), text.slice(split)];
}

/**
 * USD text: grouping, `minimum..=maximum` fraction digits (half away from
 * zero), a leading `−` (U+2212) for a negative value (`−$5.00`). Nonzero
 * amounts below display precision use a signed threshold (`<$0.01`); only
 * exact zero prints as zero. Non-finite values print as `$NaN` / `$∞`.
 */
function usdText(value: number, minimum: number, maximum: number): string {
  if (Number.isNaN(value)) return "$NaN";
  const sign = value < 0 ? MINUS : "";
  if (!Number.isFinite(value)) return `${sign}$∞`;
  if (value !== 0 && Math.abs(value) < Number(`1e-${maximum}`)) {
    const threshold = maximum === 0 ? "1" : `0.${"0".repeat(maximum - 1)}1`;
    return `${sign}<$${threshold}`;
  }
  const min = Math.min(minimum, maximum);
  const [int, rounded] = roundHalfAway(Math.abs(value), maximum);
  let frac = rounded;
  while (frac.length > min && frac.endsWith("0")) frac = frac.slice(0, -1);
  frac = frac.padEnd(min, "0");
  const shownSign = isAllZero(int + frac) ? "" : sign;
  const grouped = groupThousands(int);
  return frac ? `${shownSign}$${grouped}.${frac}` : `${shownSign}$${grouped}`;
}

/**
 * Format a number as USD currency (en-US, half away from zero), matching the
 * Rust formatter shared with native (`format_money` / `format_currency`).
 * A whole-dollar amount drops its `.00` (`$2,270`) and any other amount keeps
 * its cents (`$2,270.50`).
 * @param value - The number to format
 * @param decimals - Maximum fraction digits (default: 2)
 * @param options - `minimumFractionDigits`, for a precision that doesn't fit
 * a single "decimals" knob (e.g. sub-cent AI usage costs). `fixedCents`
 * keeps `.00` for figures in a column aligned by digit.
 */
export function formatCurrency(
  value: number,
  decimals = 2,
  options: { minimumFractionDigits?: number; fixedCents?: boolean } = {},
): string {
  const minimum = options.minimumFractionDigits ?? Math.min(2, decimals);
  const text = usdText(value, minimum, Math.max(decimals, minimum));
  const trims =
    !options.fixedCents &&
    options.minimumFractionDigits === undefined &&
    decimals === 2;
  return trims && text.endsWith(".00") ? text.slice(0, -3) : text;
}

/** Binary64's shortest decimal needs at most 324 fractional places. */
export const formatExactCurrency = (value: number): string =>
  formatCurrency(value, 324);

/** AI amounts retain sub-cent precision and distinguish unknown from zero. */
export const formatAiCost = (value: number | null | undefined): string =>
  value == null
    ? "unpriced"
    : formatCurrency(value, 6, { minimumFractionDigits: 4 });

/**
 * Compact AI cost for dense tables: 2 decimals at or above one cent (dropping
 * `.00` on whole dollars), 2 significant figures below one cent (up to 6
 * decimal places), and `"$0"` for exact zero. Pair with `CurrencyTooltip` for
 * the full precision `formatAiCost` value on hover/focus.
 */
export function formatCompactAiCost(value: number | null | undefined): string {
  if (value == null) return "unpriced";
  if (value === 0) return "$0";
  const abs = Math.abs(value);
  if (abs >= 0.01) return formatCurrency(value, 2);
  const decimals = Math.min(6, Math.max(2, 1 - Math.floor(Math.log10(abs))));
  return formatCurrency(value, decimals, { minimumFractionDigits: decimals });
}

export function formatAiCostSubtotal(
  value: number,
  unpriced: number,
  count?: number,
  complete?: boolean,
): string {
  if (value === 0 && unpriced === 0 && complete === false)
    return "unpriced · coverage unknown";
  if (value === 0 && unpriced > 0 && (count == null || unpriced >= count))
    return `${unpriced} unpriced`;
  return `${formatAiCost(value)}${unpriced > 0 ? ` known · ${unpriced} unpriced` : complete === false ? " known · coverage unknown" : ""}`;
}

/** `$3.20` or `$3.20–$4.10`; a missing upper, or one that renders the same
 * cents (an immaterial spread), prints once. */
export function formatCurrencyRange(lower: number, upper?: number): string {
  const lowerText = formatCurrency(lower);
  const upperText = upper == null ? lowerText : formatCurrency(upper);
  if (upperText !== lowerText) return `${lowerText}–${upperText}`;
  return upper != null && upper !== lower ? `≈${lowerText}` : lowerText;
}

/** Format currency in compact notation (e.g. "$1.2M"). */
export function formatCompactCurrency(value: number): string {
  if (value !== 0 && Math.abs(value) < 0.01) return formatCurrency(value);
  return typographicMinus(
    cachedNumberFormat({
      style: "currency",
      currency: "USD",
      notation: "compact",
    }).format(value),
  );
}

/**
 * Format a fixed-precision decimal number with a typographic minus sign
 * (U+2212), half-away-from-zero rounding, and no negative zero (`−1.20`, `0.00`).
 */
export function formatDecimal(value: number, decimals: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value < 0 ? `${MINUS}∞` : "∞";
  const places = Math.max(0, Math.trunc(decimals));
  const [int, rounded] = roundHalfAway(Math.abs(value), places);
  const frac = rounded.padEnd(places, "0");
  const sign = value < 0 && !isAllZero(int + frac) ? MINUS : "";
  return frac ? `${sign}${int}.${frac}` : `${sign}${int}`;
}

/** Format a plain integer with thousands separators (e.g. "1,240"). */
export function formatCount(value: number, decimals = 0): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value < 0 ? `${MINUS}∞` : "∞";
  const [int, rounded] = roundHalfAway(Math.abs(value), decimals);
  const frac = rounded.replace(/0+$/, "");
  const sign = value < 0 && !isAllZero(int + frac) ? MINUS : "";
  const grouped = groupThousands(int);
  return frac ? `${sign}${grouped}.${frac}` : `${sign}${grouped}`;
}

/** Units of something, which may be part used: "1.5" spools, never "2". */
export const formatUnits = (value: number): string => formatCount(value, 3);

/** Keep small serving sizes legible without exposing USDA float noise. */
export function formatServingSize(
  value: number,
  unit: "g" | "ml" = "g",
): string {
  const amount =
    value > 0 && value < 0.0001 ? String(value) : formatCount(value, 4);
  return amount + (unit === "ml" ? " mL" : " g");
}

/** Format a count in compact notation (e.g. "1.2K"). */
export function formatCompactCount(
  value: number,
  maximumFractionDigits?: number,
): string {
  return typographicMinus(
    cachedNumberFormat({
      notation: "compact",
      maximumFractionDigits,
    }).format(value),
  );
}

/** `$1.23`, or `<$0.01` for a nonzero amount too small to show at cent precision. */
export function formatSmallCurrency(value: number): string {
  return value !== 0 && Math.abs(value) < 0.01
    ? `${value < 0 ? MINUS : ""}<$0.01`
    : formatCurrency(value);
}

/**
 * Format a ratio (0.1234) as a percentage ("12.3%"). `signDisplay` defaults
 * to `"auto"`; pass `"exceptZero"` for a delta that should show `+`/`−`.
 */
export function formatPercent(
  value: number,
  options: {
    maximumFractionDigits?: number;
    signDisplay?: "auto" | "exceptZero";
  } = {},
): string {
  return typographicMinus(
    cachedNumberFormat({
      style: "percent",
      maximumFractionDigits: options.maximumFractionDigits ?? 1,
      signDisplay: options.signDisplay ?? "auto",
    }).format(value),
  );
}
