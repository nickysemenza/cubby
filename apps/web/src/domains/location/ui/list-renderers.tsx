import { fieldValueOf } from "@cubby/schemas/field-envelope";

import { InventoryValuationSummary } from "~/domains/location/ui/inventory-valuation-summary";
import type { ListRenderer } from "~/entity/display/list-renderer-types";
import { knownStockValue } from "~/lib/pricing-counts";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";

const valuationSummary: ListRenderer<"location"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.accessor(
        (row) => {
          const effectiveRowValuation = fieldValueOf(row.fields.valuation);
          return effectiveRowValuation
            ? knownStockValue(
                effectiveRowValuation.directValuation,
                effectiveRowValuation.directItemCount,
                effectiveRowValuation.direct,
              )
            : null;
        },
        {
          id: "valuation",
          header: "Valuation",
          cell: (info) => (
            <InventoryValuationSummary
              valuation={info.row.original.fields.valuation}
              directValue={info.getValue()}
            />
          ),
          meta: {
            className: "w-[180px]",
            numeric: true,
          },
        },
      ),
    );
  });

export const locationListRenderers = {
  "valuation-summary": valuationSummary,
} as const;
