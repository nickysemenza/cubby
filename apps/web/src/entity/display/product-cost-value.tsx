import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { formatCurrency } from "~/lib/number-format";
import {
  formatMeasuredPriceExplanation,
  formatMeasuredRateLabel,
} from "~/lib/unit-price-format";
import { useDenseCell } from "~/ui/data-ink/stacked-value";
import { useCellSurface } from "~/ui/data-ink/table/cell-surface";
import {
  DENSE_WAITING_VALUE_NODE,
  WAITING_VALUE_NODE,
} from "~/ui/machinery/value-mark";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyTooltip } from "~/ui/primitives/tooltip";

/** Cost renders only its canonical snapshot; its shared explanation owns source details. */
export function ProductCostValue({
  envelope,
}: {
  envelope: EntityFieldEnvelopeRead<"product", "output">["fields"]["cost"];
}) {
  const dense = useDenseCell();
  // A table column aligns by digit, so an item cost keeps whole-dollar cents.
  const fixedCents = useCellSurface() === "table";
  if (envelope.result.kind === "missing")
    return dense ? DENSE_WAITING_VALUE_NODE : WAITING_VALUE_NODE;
  const cost = fieldValueOf(envelope);
  if (!cost) return <NoneValue />;
  if (cost.kind === "item")
    return fixedCents
      ? formatCurrency(cost.amount, 2, { fixedCents: true })
      : (cost.label ?? formatCurrency(cost.amount));
  if (cost.kind === "measured") {
    const label = cost.label ?? formatMeasuredRateLabel(cost.rate, cost.unit);
    const explanation = formatMeasuredPriceExplanation(cost);
    return (
      <LazyTooltip content={explanation} side="top">
        <button type="button" aria-label={`${label}. ${explanation}`}>
          {label}
        </button>
      </LazyTooltip>
    );
  }
  const label = cost.label ?? `${formatCurrency(cost.amount)} / charge`;
  const explanation = `${countLabel(cost.chargeCount, "charge")}. Latest dated charge: ${cost.latestCharge === null ? "not recorded" : formatCurrency(cost.latestCharge)}. Average of positive actual charges; not a monthly rate.`;
  return (
    <LazyTooltip content={explanation} side="top">
      <button
        type="button"
        aria-label={`${formatCurrency(cost.amount)} per charge. ${explanation}`}
      >
        {label}
      </button>
    </LazyTooltip>
  );
}
