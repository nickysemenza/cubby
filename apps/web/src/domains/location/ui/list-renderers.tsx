import { fieldValueOf } from "@cubby/schemas/field-envelope";

import { InventoryValuationSummary } from "~/domains/location/ui/inventory-valuation-summary";
import type { ListRenderer } from "~/entity/display/list-renderer-types";
import { createSingleEntityInlineLinkColumn } from "~/entity/table/column-helpers";
import { knownStockValue } from "~/lib/pricing-counts";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";

// The Product a location IS ("Is a"): a bin or fixture that is itself a
// catalogued Product.
const productLink: ListRenderer<"location"> = (helper, queryClient) =>
  createCubbyColumnCollection((add) => {
    add(
      createSingleEntityInlineLinkColumn(
        queryClient,
        helper,
        "product",
        "product",
        {
          header: "Is a",
          className: "w-56",
        },
      ),
    );
  });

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
  "product-link": productLink,
  "valuation-summary": valuationSummary,
} as const;
