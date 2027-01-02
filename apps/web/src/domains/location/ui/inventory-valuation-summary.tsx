import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";

import { formatCurrency } from "~/lib/number-format";
import { formatPricingCountsSummary } from "~/lib/pricing-counts";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import { Description } from "~/ui/primitives/description";
import { NoneValue } from "~/ui/primitives/none-value";

interface InventoryValuationSummaryProps {
  /** The canonical rollup retains missing results and refresh diagnostics. */
  valuation: EntityFieldEnvelopeRead<"location", "list">["fields"]["valuation"];
  directValue: number | null;
}

export function InventoryValuationSummary({
  valuation,
  directValue,
}: InventoryValuationSummaryProps) {
  const effectiveValuation = fieldValueOf(valuation);
  const pricingSummary = effectiveValuation
    ? formatPricingCountsSummary(effectiveValuation.direct)
    : null;
  return (
    <div>
      <Description as="div" size="xs">
        <FieldRecordValue record={{ fields: { valuation } }} field="valuation">
          {directValue === null ? (
            <NoneValue />
          ) : (
            formatCurrency(directValue, 2, { fixedCents: true })
          )}
        </FieldRecordValue>
        {pricingSummary && <span className="ml-1">({pricingSummary})</span>}
      </Description>
    </div>
  );
}
