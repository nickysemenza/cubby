import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";

import { formatCurrency } from "~/lib/number-format";
import {
  formatPricingCountsSummary,
  knownStockValue,
} from "~/lib/pricing-counts";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import { Description } from "~/ui/primitives/description";
import { NoneValue } from "~/ui/primitives/none-value";

type Variant = "compact" | "full";

interface InventoryValuationSummaryProps {
  /** The canonical rollup retains missing results and refresh diagnostics. */
  valuation: EntityFieldEnvelopeRead<"location", "list">["fields"]["valuation"];
  variant?: Variant;
  className?: string;
}

export function InventoryValuationSummary({
  valuation,
  variant = "compact",
  className,
}: InventoryValuationSummaryProps) {
  const effectiveValuation = fieldValueOf(valuation);
  const pricingSummary = effectiveValuation
    ? formatPricingCountsSummary(effectiveValuation.direct)
    : null;
  const directValue = effectiveValuation
    ? knownStockValue(
        effectiveValuation.directValuation,
        effectiveValuation.directItemCount,
        effectiveValuation.direct,
      )
    : null;
  const value = (
    <FieldRecordValue record={{ fields: { valuation } }} field="valuation">
      {directValue === null ? <NoneValue /> : formatCurrency(directValue)}
    </FieldRecordValue>
  );

  if (variant === "compact") {
    return (
      <div className={className}>
        <Description as="div" size="xs">
          {value}
          {pricingSummary && <span className="ml-1">({pricingSummary})</span>}
        </Description>
      </div>
    );
  }

  return (
    <div className={className}>
      <div className="text-lg font-semibold">{value}</div>
      {pricingSummary && (
        <Description as="div" size="xs">
          {pricingSummary}
        </Description>
      )}
    </div>
  );
}
