import { currencyMinorDigits } from "~/lib/number-format";

/** Shop records integer minor units in the original currency, including XXX (hundredths). */
export function shopAmount(minor: bigint, currency: string | null) {
  const integer = Number(minor);
  if (!Number.isSafeInteger(integer))
    throw new RangeError("Shop amount exceeds the supported range.");
  return integer / 10 ** (currency ? currencyMinorDigits(currency) : 2);
}
