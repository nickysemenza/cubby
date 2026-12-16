import { currencyMinorDigits } from "~/lib/number-format";

export function parseSettlementMinor(
  literal: string,
  currency: string,
): number | null {
  const match =
    /^(-?)(?:([0-9]+|[0-9]{1,3}(?:,[0-9]{3})+))(?:\.([0-9]+))?$/u.exec(literal);
  if (!match) return null;
  const [, sign, whole, fraction = ""] = match;
  const digits = currencyMinorDigits(currency);
  if (fraction.length > digits || whole!.length > 25) return null;
  const minor = Number(
    whole!.replaceAll(",", "") + fraction.padEnd(digits, "0"),
  );
  if (!Number.isSafeInteger(minor) || minor > 100_000_000_000_000) return null;
  return sign ? -minor : minor;
}
