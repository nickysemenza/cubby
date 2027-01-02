import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { type FC, useMemo } from "react";

import {
  computePerUnitPrices,
  type PerUnitPrices,
} from "~/lib/price-mapping-utils";
import {
  getProductDisplays,
  type ProductMappingInput,
} from "~/lib/unit-mapping-utils";
import { formatPerUnitPrice, formatUnitPrice } from "~/lib/unit-price-format";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/**
 * The derived per-unit price for one product's conversion graph.
 *
 * Renders nothing when the product has no path to money — a product with no
 * price, or a measure the graph can't reach. Blank is the honest output there;
 * the alternative is a confident-looking wrong number.
 */
export const UnitPriceLine: FC<{
  mappings?: UnitMapping[];
  /** Product input for `product_display_batch` (honors measured prices). */
  product?: ProductMappingInput;
  /** Pre-computed unit prices from `product_display_batch`. Pass `null` when explicitly unpriced. */
  prices?: PerUnitPrices | null;
  /** Compact hides the label and the per-gram figure (list/table cells). */
  compact?: boolean;
}> = ({ mappings = [], product, prices: suppliedPrices, compact = false }) => {
  const prices = useMemo(() => {
    if (suppliedPrices !== undefined) return suppliedPrices;
    if (product) return getProductDisplays([product])[0]?.unitPrice ?? null;
    return computePerUnitPrices(mappings);
  }, [suppliedPrices, product, mappings]);
  if (!prices?.natural) return null;

  const natural = formatPerUnitPrice(prices.natural);
  // Per-gram is the cross-product comparator, so it is worth its own figure —
  // but it is redundant when grams ARE the natural basis.
  const perGram =
    prices.perGram !== null && prices.natural.unit !== "g"
      ? `${formatUnitPrice(prices.perGram)}/g`
      : null;

  if (compact) {
    return (
      <LazyTooltip content="Derived unit price">
        <span
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Tooltip trigger must take keyboard focus.
          tabIndex={0}
          className="rounded-chip font-mono tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {natural}
        </span>
      </LazyTooltip>
    );
  }

  return (
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <span className="eyebrow">Unit price</span>
      <span className="font-mono text-sm text-foreground-strong tabular-nums">
        {natural}
      </span>
      {perGram && (
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {perGram}
        </span>
      )}
    </div>
  );
};
