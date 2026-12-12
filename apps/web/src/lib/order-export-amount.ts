import type { OrderExportAmount } from "@cubby/schemas/order-export";

import { currencyMinorDigits } from "./number-format";
export function formatOrderExportAmount({
  currency,
  minor,
}: OrderExportAmount) {
  const digits = currencyMinorDigits(currency);
  const literal = Math.abs(minor)
    .toString()
    .padStart(digits + 1, "0");
  const decimal = digits
    ? `${literal.slice(0, -digits)}.${literal.slice(-digits)}`
    : literal;
  return `${currency} ${minor < 0 ? "−" : ""}${decimal}`;
}
