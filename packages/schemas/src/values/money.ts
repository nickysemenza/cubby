/** Convert a dollar amount to the integer-cent domain used for comparisons. */
export const cents = (value: number): number => Math.round(value * 100);

/** Convert integer cents back to dollars. */
export const dollars = (value: number): number => value / 100;

/** Round a dollar amount to whole cents, staying in dollars. */
export const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Dollar-number wires remain compatible with shipped clients. Account in bigint
 * minor units, then convert only at a checked wire/display boundary. */
const MAX_MONEY_MINOR = 100_000_000_000_000n;

export const moneyToMinor = (value: number): bigint => {
  if (!Number.isFinite(value)) throw new RangeError("Money must be finite.");
  const [coefficient, exponentText = "0"] = String(value)
    .toLowerCase()
    .split("e");
  const [whole, fraction = ""] = coefficient!.split(".");
  const digits = BigInt(`${whole}${fraction}`);
  const scale = Number(exponentText) - fraction.length + 2;
  const divisor = scale < 0 ? 10n ** BigInt(-scale) : 1n;
  if (digits % divisor !== 0n)
    throw new RangeError("Settled money must resolve to an exact whole cent.");
  const minor = scale < 0 ? digits / divisor : digits * 10n ** BigInt(scale);
  if (minor < -MAX_MONEY_MINOR || minor > MAX_MONEY_MINOR)
    throw new RangeError(
      "Money exceeds the supported dollar-number wire range.",
    );
  return minor;
};

export const minorToMoney = (minor: bigint): number => {
  if (minor < -MAX_MONEY_MINOR || minor > MAX_MONEY_MINOR)
    throw new RangeError(
      "Money exceeds the supported dollar-number wire range.",
    );
  const value = Number(minor) / 100;
  if (moneyToMinor(value) !== minor)
    throw new RangeError(
      "Money cannot round-trip through the dollar-number wire.",
    );
  return value;
};

export const nullableMinorToMoney = (minor: bigint | null): number | null =>
  minor === null ? null : minorToMoney(minor);

/** Whole-cent dollars, tolerating binary float noise as the retired
 * whole-cent check did, to exact minor units; anything else is refused. */
export const wholeCentToMinor = (value: number): bigint => {
  const scaled = value * 100;
  const minor = Math.round(scaled);
  if (!Number.isFinite(scaled) || Math.abs(scaled - minor) >= 1e-7)
    throw new RangeError("Money must resolve to a whole cent.");
  return BigInt(minor);
};

export const nullableWholeCentToMinor = (value: number | null): bigint | null =>
  value === null ? null : wholeCentToMinor(value);

/**
 * ISO-4217 minor-unit exponents for currencies that are not two-decimal.
 * HUF and TWD are listed as zero-decimal because card networks and receipts
 * settle them in whole units. Every other code defaults to two decimals.
 */
export const CURRENCY_MINOR_DIGITS: Readonly<Record<string, number>> = {
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  HUF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  TWD: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
};

/** The number of minor-unit digits for an ISO-4217 code (2 unless listed). */
export const currencyMinorDigits = (code: string): number =>
  CURRENCY_MINOR_DIGITS[code.trim().toUpperCase()] ?? 2;

/** ISO-4217 codes that are funds, metals, or test codes, never a fiat price. */
const NON_FIAT_CURRENCIES = new Set([
  "XAG",
  "XAU",
  "XBA",
  "XBB",
  "XBC",
  "XBD",
  "XDR",
  "XPD",
  "XPT",
  "XSU",
  "XTS",
  "XUA",
  "XXX",
]);

let knownIsoCurrencies: ReadonlySet<string> | null | undefined;
const isoCurrencies = (): ReadonlySet<string> | null => {
  if (knownIsoCurrencies === undefined) {
    try {
      knownIsoCurrencies = new Set(Intl.supportedValuesOf("currency"));
    } catch {
      // SILENT: a runtime without ICU currency data falls back to code shape.
      knownIsoCurrencies = null;
    }
  }
  return knownIsoCurrencies;
};

/**
 * True when `code` is a three-letter ISO-4217 fiat currency (excluding metals,
 * funds, test codes, and arbitrary non-fiat loyalty/certificate units).
 */
export const isIso4217FiatCurrency = (code: string | null): boolean => {
  if (code === null || !/^[A-Z]{3}$/u.test(code)) return false;
  if (NON_FIAT_CURRENCIES.has(code)) return false;
  return isoCurrencies()?.has(code) ?? true;
};

/**
 * A non-USD ISO-4217 fiat code Cubby can store source amounts in and estimate
 * through the reference-rate feed.
 */
export const isSupportedForeignCurrency = (code: string | null): boolean =>
  code !== "USD" && isIso4217FiatCurrency(code);

let cachedForeignCurrencies: readonly string[] | undefined;

/** All supported non-USD ISO-4217 fiat currency codes (sorted). */
export const supportedForeignCurrencies = (): readonly string[] => {
  if (cachedForeignCurrencies === undefined) {
    const known = isoCurrencies();
    cachedForeignCurrencies = known
      ? [...known].filter((code) => isSupportedForeignCurrency(code)).sort()
      : [];
  }
  return cachedForeignCurrencies;
};

/** Normalize a candidate currency code, returning null for non-fiat units. */
export const normalizeIso4217Currency = (
  code: string | null,
): string | null => {
  if (code === null) return null;
  const upper = code.trim().toUpperCase();
  return isIso4217FiatCurrency(upper) ? upper : null;
};

const MAX_SOURCE_MINOR = 100_000_000_000_000;

const assertSourceMinor = (minor: number): void => {
  if (!Number.isSafeInteger(minor))
    throw new RangeError("Source money must be a whole minor-unit integer.");
  if (Math.abs(minor) > MAX_SOURCE_MINOR)
    throw new RangeError("Source money exceeds the supported range.");
};

/** A source-currency major amount (`563.5` EUR, `1000` JPY) to exact minor units. */
export const sourceMajorToMinor = (major: number, currency: string): number => {
  const scaled = major * 10 ** currencyMinorDigits(currency);
  const minor = Math.round(scaled);
  if (!Number.isFinite(scaled) || Math.abs(scaled - minor) >= 1e-7)
    throw new RangeError(
      `Source money must resolve to a whole ${currency} minor unit.`,
    );
  // Normalize -0 so a zero amount always stores and compares as 0.
  const normalized = minor === 0 ? 0 : minor;
  assertSourceMinor(normalized);
  return normalized;
};

/** Source-currency minor units back to a major amount. */
export const sourceMinorToMajor = (minor: number, currency: string): number => {
  assertSourceMinor(minor);
  return minor / 10 ** currencyMinorDigits(currency);
};

const CURRENCY_PREFIX: Readonly<Record<string, string>> = {
  AUD: "A$",
  CAD: "CA$",
  CHF: "CHF ",
  CNY: "CN¥",
  EUR: "€",
  GBP: "£",
  HKD: "HK$",
  INR: "₹",
  JPY: "¥",
  KRW: "₩",
  MXN: "MX$",
  NZD: "NZ$",
  USD: "$",
};

const groupThousands = (digits: string): string =>
  digits.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");

/**
 * Source-currency minor units as display text with the currency's exact
 * decimals: `€563.50`, `¥1,000`, `-£4.20`, `12.345 KWD`. A whole amount drops
 * its zero fraction (`€563`, `15 SGD`), as USD money does.
 */
export const formatSourceMoney = (minor: number, currency: string): string => {
  assertSourceMinor(minor);
  const code = currency.trim().toUpperCase();
  const digits = currencyMinorDigits(code);
  const text = String(Math.abs(minor)).padStart(digits + 1, "0");
  const whole = groupThousands(text.slice(0, text.length - digits));
  const fraction = text.slice(text.length - digits);
  const amount =
    digits === 0 || /^0+$/u.test(fraction) ? whole : `${whole}.${fraction}`;
  const sign = minor < 0 ? "-" : "";
  const prefix = CURRENCY_PREFIX[code];
  return prefix === undefined
    ? `${sign}${amount} ${code}`
    : `${sign}${prefix}${amount}`;
};

const forwardFxRateFormat = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
  useGrouping: false,
});

/**
 * One FX rate (quote units per one source unit) as reader-facing text. A
 * rate below 0.1 reads inverted (`1 USD = 148.5 JPY`); otherwise it reads
 * forward to four decimals (`1 EUR = 1.1627 USD`). Intl rounds decimal ties
 * away from zero, matching recipebridge.
 */
export const formatFxRate = (
  rate: number,
  sourceCurrency: string,
  quoteCurrency = "USD",
): string => {
  if (!Number.isFinite(rate) || rate <= 0)
    throw new RangeError("An FX rate must be a positive finite number.");
  const source = sourceCurrency.trim().toUpperCase();
  const quote = quoteCurrency.trim().toUpperCase();
  if (rate >= 0.1)
    return `1 ${source} = ${forwardFxRateFormat.format(rate)} ${quote}`;
  const inverse = 1 / rate;
  if (!Number.isFinite(inverse)) return "";
  // Four significant figures, never rounding away integer digits.
  const integerDigits = Math.floor(Math.log10(inverse)) + 1;
  const decimals = Math.max(0, 4 - integerDigits);
  const amount = inverse.toLocaleString("en-US", {
    maximumFractionDigits: decimals,
  });
  return `1 ${quote} = ${amount} ${source}`;
};

/**
 * Split `targetMinor` across `weights` in signed proportion, rounding by
 * deterministic largest remainder (ties go to the earlier weight). The result
 * always sums exactly to `targetMinor`; a zero weight always receives 0n, and
 * a weight whose exact share is whole is never adjusted.
 */
export const allocateProportionalMinor = (
  targetMinor: bigint,
  weights: readonly bigint[],
): bigint[] => {
  let total = weights.reduce((sum, weight) => sum + weight, 0n);
  if (total === 0n) {
    if (targetMinor === 0n) return weights.map(() => 0n);
    throw new RangeError(
      "Cannot allocate a non-zero amount across weights that sum to zero.",
    );
  }
  // Keep the denominator positive so floor division and remainders are uniform.
  const flip = total < 0n ? -1n : 1n;
  total *= flip;
  const parts = weights.map((weight, index) => {
    const numerator = targetMinor * weight * flip;
    let floor = numerator / total;
    let remainder = numerator - floor * total;
    if (remainder < 0n) {
      floor -= 1n;
      remainder += total;
    }
    return { index, floor, remainder };
  });
  const result = parts.map(({ floor }) => floor);
  let leftover = targetMinor - result.reduce((sum, value) => sum + value, 0n);
  const ranked = parts
    .filter(({ remainder }) => remainder > 0n)
    .sort((a, b) =>
      a.remainder === b.remainder
        ? a.index - b.index
        : a.remainder > b.remainder
          ? -1
          : 1,
    );
  for (const { index } of ranked) {
    if (leftover === 0n) break;
    result[index]! += 1n;
    leftover -= 1n;
  }
  return result;
};
