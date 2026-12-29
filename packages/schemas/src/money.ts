import { z } from "zod";
import { moneyToMinor, wholeCentToMinor } from "@cubby/schemas/values/money";

const isWholeCentAmount = (value: number): boolean => {
  try {
    wholeCentToMinor(value);
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
};

export const wholeCentAmount = z
  .number()
  .finite()
  .refine(isWholeCentAmount, "amount must resolve to a whole cent");

// A dollar-denominated field (cost/price/total/spend/budget/valuation/…)
// follows the same read-vs-write split as `amount`/`positiveAmount` in
// codec.ts: write boundaries reject a negative dollar figure, read/output
// shapes stay unconstrained. Unlike `positiveAmount` (which requires a
// strictly-positive value), the write variant here is `.nonnegative()` — $0
// is a legitimate cost (a free sample, a $0 line item) — matching every
// existing `.nonnegative()` money write site in this package; it is named
// "positive" only to keep the read/write pair's naming parallel to
// `amount`/`positiveAmount`.
//
// - `money` / `moneyNullable`: read shapes.
// - `positiveMoney` / `positiveMoneyNullable`: write boundaries.
export const money = z.number();
export const moneyNullable = money.nullable();
export const positiveMoney = z.number().nonnegative();
export const positiveMoneyNullable = positiveMoney.nullable();

/** Exact settled-dollar input; the numeric JSON shape is retained for native clients. */
export const settledMoney = z.number().refine((value) => {
  try {
    moneyToMinor(value);
    return true;
  } catch {
    return false;
  }
}, "money must be exact whole cents within the supported dollar-number wire range");

/** Strict three-letter uppercase ISO-4217 currency code. */
export const currencyCode = z.string().regex(/^[A-Z]{3}$/u);

/** Input currency code normalized to uppercase ISO-4217. */
export const normalizedCurrencyCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/u, "currency must be a three-letter ISO-4217 code");

/** A non-USD ISO-4217 code a foreign-currency purchase or expense was stated in. */
export const foreignCurrencyCode = normalizedCurrencyCode.refine(
  (code) => code !== "USD",
  "sourceCurrency must be non-USD",
);

/** How a foreign amount's USD figure was reached. */
export const fxStatusSchema = z.enum(["estimated", "settled", "manual"]);

/** A source-currency amount in that currency's ISO-4217 minor units. */
export const sourceMinorAmount = z
  .number()
  .int()
  .refine(
    (value) => Math.abs(value) <= 100_000_000_000_000,
    "source amount exceeds the supported minor-unit range",
  );

/** USD per one source-currency unit. */
export const positiveFxRate = z.number().positive().lt(1_000_000);
