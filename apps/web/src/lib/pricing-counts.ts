type PricingCounts = {
  priced: number;
  missingPricing: number;
  missingConversion?: number;
  unknownValuation?: number;
  miscNoPrice: number;
};

/** An empty location and stock with a known zero both have a value of zero. */
export function knownStockValue(
  value: number,
  count: number,
  counts: PricingCounts,
) {
  return count === 0 || counts.priced > 0 ? value : null;
}

export function formatPricingCountsSummary(
  counts: PricingCounts | undefined | null,
): string | null {
  if (!counts) return null;
  const parts: string[] = [];
  if (counts.missingPricing > 0) {
    const label =
      counts.missingConversion === undefined ? "unvalued" : "missing price";
    parts.push(`${counts.missingPricing} ${label}`);
  }
  if (counts.missingConversion)
    parts.push(`${counts.missingConversion} without a conversion to price`);
  if (counts.unknownValuation)
    parts.push(`${counts.unknownValuation} without valuation evidence`);
  if (counts.miscNoPrice > 0) {
    parts.push(`${counts.miscNoPrice} misc`);
  }
  return parts.length > 0 ? parts.join(", ") : null;
}
