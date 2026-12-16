import type { LocationId } from "@cubby/schemas/identifiers";

/**
 * Location's stored valuation rollup (ADR 0021). The rollup is a whole-tree
 * fold over the published inventory valuations, so recomputing a batch of
 * locations reads the tree once and never values inventory itself.
 */
import { knownStockValue } from "~/lib/pricing-counts";
import type {
  DerivedCompute,
  DerivedComputed,
} from "~/server/generic/derived/repo/compute";

import { computeLocationValuations } from "./valuation";

const locationRollupCompute: DerivedCompute = async (db, ids) => {
  const rollups = await computeLocationValuations(db, true);
  const out = new Map<string, DerivedComputed>();
  for (const id of ids) {
    // SAFETY: the drain passes ids of `location.valuationRollup` marks only.
    const rollup = rollups.get(id as LocationId);
    if (!rollup) continue;
    const { basis, ...value } = rollup;
    out.set(id, {
      value,
      sort: knownStockValue(
        value.directValuation,
        value.directItemCount,
        value.direct,
      ),
      decision: {
        outcome: { kind: "value" },
        provenance: { kind: "computed" },
        evidence: basis,
      },
    });
  }
  return out;
};

export const locationDerivedComputes = {
  "location.valuationRollup": locationRollupCompute,
};
