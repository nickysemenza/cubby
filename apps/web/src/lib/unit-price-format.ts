import {
  type ComputedFieldEnvelopeValue,
  fieldValueOf,
} from "@cubby/schemas/field-envelope";
import type {
  ProductAveragePrice,
  ProductMeasuredPrice,
} from "@cubby/schemas/product-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";

const EMPTY_MEASURED_PRICES: readonly ProductMeasuredPrice[] = [];

type PricingEnvelope = ComputedFieldEnvelopeValue<{
  readonly measuredPrices?: readonly ProductMeasuredPrice[] | null;
  readonly averagePrices?: readonly ProductAveragePrice[] | null;
}>;

/**
 * Read `measuredPrices` from a product's `fields.pricing` envelope, returning
 * an empty list when cached rows from an older version omit `fields.pricing`
 * or when the field is empty.
 */
export const measuredPricesOf = (
  fields: { readonly pricing?: PricingEnvelope | null } | null | undefined,
): readonly ProductMeasuredPrice[] => {
  const pricing = fields?.pricing;
  if (!pricing) return EMPTY_MEASURED_PRICES;
  return fieldValueOf(pricing)?.measuredPrices ?? EMPTY_MEASURED_PRICES;
};

/**
 * Read `averagePrices` from a product's `fields.pricing` envelope, preserving
 * `undefined` when absent (old publication — keep the legacy rule) vs `[]` when
 * explicitly empty.
 */
export const averagePricesOf = (
  fields: { readonly pricing?: PricingEnvelope | null } | null | undefined,
): readonly ProductAveragePrice[] | undefined => {
  const pricing = fields?.pricing;
  if (!pricing) return undefined;
  const groups = fieldValueOf(pricing)?.averagePrices;
  return groups == null ? undefined : groups;
};

/**
 * The prices that may stand in when no average converts.
 *
 * Average groups hold every price a product has and are read live, while the
 * valuation and measured prices are published later. So once groups are known, a
 * price they no longer support belongs to a record that is gone. Without groups
 * (an old publication) every stored price still counts.
 */
export const productPriceInputs = ({
  price,
  measuredPrices,
  averagePrices,
}: {
  price: number | null;
  measuredPrices: readonly ProductMeasuredPrice[];
  averagePrices: readonly ProductAveragePrice[] | null | undefined;
}): {
  price: number | null;
  measuredPrices: readonly ProductMeasuredPrice[];
  averagePrices?: readonly ProductAveragePrice[];
} =>
  averagePrices == null
    ? { price, measuredPrices }
    : {
        price: averagePrices.some((group) => group.unit === "each")
          ? price
          : null,
        measuredPrices: EMPTY_MEASURED_PRICES,
        averagePrices,
      };

/**
 * A comparable unit price needs more precision than money usually does: onions
 * land near $0.003/g, and the 2-decimal default renders that as $0.00 — worse
 * than showing nothing, because it reads as free.
 *
 * The precision follows the magnitude to keep at least two significant digits
 * for comparable prices. Below $0.00001, show a nonzero threshold.
 */
export const formatUnitPrice = (price: number): string => {
  if (price === 0) return formatCurrency(0);
  const magnitude = Math.abs(price);
  if (magnitude >= 0.00001 && magnitude < 0.0001) {
    return formatCurrency(price, 6);
  }
  const decimals = magnitude >= 1 ? 2 : magnitude >= 0.01 ? 3 : 5;
  return formatCurrency(price, decimals);
};

/**
 * "$3.49/ea", "$0.085/fl oz": one unit price against its natural basis. A
 * count reads "ea" so a table column stays narrow; measures keep their names.
 */
export const formatPerUnitPrice = (natural: {
  price: number;
  unit: string;
}): string =>
  `${formatUnitPrice(natural.price)}/${natural.unit === "each" ? "ea" : natural.unit}`;

/**
 * "$6.99 / lb", "$2.50 / lb", "$0.003 / g": per-1-unit measured price label
 * for a product without a per-each valuation price.
 */
export const formatMeasuredRateLabel = (rate: number, unit: string): string =>
  `${formatUnitPrice(rate)} / ${unit}`;

export const formatMeasuredPriceLabel = (
  measured: Pick<ProductMeasuredPrice, "price" | "amount">,
): string =>
  formatMeasuredRateLabel(
    measured.price / measured.amount.value,
    measured.amount.unit,
  );

/**
 * Provenance summary for a measured price: "Paid, 9 receipts" or
 * "Amazon, Dec 30" (with "estimate" when estimated).
 */
export const formatMeasuredPriceExplanation = (
  measured: Pick<
    ProductMeasuredPrice,
    "basis" | "receiptCount" | "seller" | "seenOn" | "estimated"
  >,
): string => {
  if (measured.basis === "paid") {
    return `Paid, ${countLabel(measured.receiptCount ?? 1, "receipt")}`;
  }
  const parts: string[] = [];
  if (measured.seller) parts.push(measured.seller);
  if (measured.seenOn)
    parts.push(formatCalendarDay(measured.seenOn, "monthDay"));
  if (parts.length === 0) {
    return measured.estimated ? "Saved price estimate" : "Saved price";
  }
  if (!measured.seller) parts.unshift("Saved price");
  if (measured.estimated) parts.push("estimate");
  return parts.join(", ");
};
