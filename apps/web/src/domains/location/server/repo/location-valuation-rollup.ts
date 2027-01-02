/**
 * Pure tree-rollup for per-location inventory valuation — no DB/IO, so it's
 * unit-testable in isolation. The location drain publishes its rollup from
 * the latest inventory snapshots.
 *
 * `direct` = items placed at a location; `total` = direct + all descendants.
 */

import type { LocationId } from "@cubby/schemas/identifiers";
import type { InventoryValuationBasis } from "@cubby/schemas/inventory";
import type {
  LocationValuation,
  LocationValuationBasisEvidence,
} from "@cubby/schemas/location";
import { isMiscProduct } from "@cubby/schemas/values/constants";
import { round2 } from "@cubby/schemas/values/money";

// Inventory valuations are cents-precision reals; summing them can leave float
// dust, so each persisted total is rounded to two decimals with `round2`.

interface DirectAgg {
  valuation: number;
  itemCount: number;
  priced: number;
  receipt: number;
  averagePaid: number;
  kitShare: number;
  replacement: number;
  replacementCount: number;
  missingPricing: number;
  missingConversion: number;
  unknownValuation: number;
  miscNoPrice: number;
  /** Fixed installations, tallied apart from the countable figures above. */
  installedValuation: number;
  installedItemCount: number;
  /**
   * The vessels standing directly in this location — the child locations that
   * ARE products. Their price is not stock held here, so it stays out of
   * `valuation` entirely.
   */
  containerValuation: number;
  containerItemCount: number;
}

const emptyAgg = (): DirectAgg => ({
  valuation: 0,
  itemCount: 0,
  priced: 0,
  receipt: 0,
  averagePaid: 0,
  kitShare: 0,
  replacement: 0,
  replacementCount: 0,
  missingPricing: 0,
  missingConversion: 0,
  unknownValuation: 0,
  miscNoPrice: 0,
  installedValuation: 0,
  installedItemCount: 0,
  containerValuation: 0,
  containerItemCount: 0,
});

/**
 * Compute every location's valuation rollup from the flat inventory + location
 * lists. A computed amount, including zero, counts as priced.
 */
export function rollupLocationValuations(
  entries: {
    locationId: LocationId;
    valuation: number | null;
    replacementValue?: number | null;
    valuationBasis?: InventoryValuationBasis | null;
    valuationGap?: "price" | "conversion" | "unknown";
    placement?: "stock" | "installed";
    productName: string;
  }[],
  locations: {
    id: LocationId;
    parentId: LocationId | null;
    /** Effective price of the SKU this location IS, when it is one. */
    productPrice?: number | null;
  }[],
): Map<
  LocationId,
  LocationValuation & { basis: LocationValuationBasisEvidence }
> {
  const direct = new Map<LocationId, DirectAgg>();
  for (const e of entries) {
    let agg = direct.get(e.locationId);
    if (!agg) {
      agg = emptyAgg();
      direct.set(e.locationId, agg);
    }
    // Fixtures never reach the countable tallies, including the pricing
    // breakdown: a "missing price" nudge you cannot act on by walking to a
    // shelf is noise, and it would cap the pricing coverage meter forever.
    if (e.placement === "installed") {
      agg.installedItemCount += 1;
      if (e.valuation !== null) {
        agg.installedValuation += e.valuation;
      }
      continue;
    }
    agg.itemCount += 1;
    if (e.replacementValue != null) {
      agg.replacement += e.replacementValue;
      agg.replacementCount++;
    }
    if (e.valuation !== null) {
      agg.valuation += e.valuation;
      agg.priced += 1;
      if (e.valuationBasis === "receipt") agg.receipt += 1;
      if (e.valuationBasis === "average_paid") agg.averagePaid += 1;
      if (e.valuationBasis === "kit_share") agg.kitShare++;
    } else if (e.valuationGap === "conversion") {
      agg.missingConversion += 1;
    } else if (e.valuationGap === "unknown") {
      agg.unknownValuation += 1;
    } else if (isMiscProduct(e.productName)) {
      agg.miscNoPrice += 1;
    } else {
      agg.missingPricing += 1;
    }
  }

  // A location that IS a product contributes its own price to its PARENT's
  // container tally, never to its own: "what is on this shelf" and "what is
  // this shelf" are different questions — the same split `installed` draws.
  //
  // Home is the only top-level location and is not a Product, so every vessel
  // location has a real parent that can own this container tally.
  for (const l of locations) {
    if (!l.parentId || l.productPrice == null) continue;
    let agg = direct.get(l.parentId);
    if (!agg) {
      agg = emptyAgg();
      direct.set(l.parentId, agg);
    }
    agg.containerValuation += l.productPrice;
    agg.containerItemCount += 1;
  }

  // Tree rollup: total = direct + Σ descendants (post-order, memoized).
  const childrenOf = new Map<LocationId, LocationId[]>();
  for (const l of locations) {
    if (l.parentId) {
      const sibs = childrenOf.get(l.parentId);
      if (sibs) sibs.push(l.id);
      else childrenOf.set(l.parentId, [l.id]);
    }
  }

  type Rollup = LocationValuation & { basis: LocationValuationBasisEvidence };
  const acyclicMemo = new Map<LocationId, Rollup>();
  const rollups = new Map<LocationId, Rollup>();
  const visiting = new Set<LocationId>();
  const computeTotal = (
    id: LocationId,
  ): { rollup: Rollup; cyclic: boolean } => {
    const memo = acyclicMemo.get(id);
    if (memo) return { rollup: memo, cyclic: false };
    const d = direct.get(id) ?? emptyAgg();
    let totalValuation = d.valuation;
    let totalItemCount = d.itemCount;
    let tPriced = d.priced;
    let tReceipt = d.receipt;
    let tAveragePaid = d.averagePaid;
    let tKitShare = d.kitShare;
    let replacement = d.replacement;
    let replacementCount = d.replacementCount;
    let tMissing = d.missingPricing;
    let tConversion = d.missingConversion;
    let tUnknown = d.unknownValuation;
    let tMisc = d.miscNoPrice;
    let totalInstalledValuation = d.installedValuation;
    let totalInstalledItemCount = d.installedItemCount;
    let totalContainerValuation = d.containerValuation;
    let totalContainerItemCount = d.containerItemCount;
    // Guard against a malformed parent cycle (wouldCreateParentCycle should
    // prevent these, but never recurse forever or double-count on bad data).
    visiting.add(id);
    let cyclic = false;
    for (const childId of childrenOf.get(id) ?? []) {
      if (visiting.has(childId)) {
        cyclic = true;
        continue;
      }
      const { rollup: ct, cyclic: childCyclic } = computeTotal(childId);
      if (childCyclic) cyclic = true;
      totalValuation += ct.totalValuation;
      totalItemCount += ct.totalItemCount;
      tPriced += ct.total.priced;
      tReceipt += ct.basis.total.receipt;
      tAveragePaid += ct.basis.total.averagePaid;
      tKitShare += ct.basis.total.kitShare;
      replacement += ct.basis.total.replacement?.value ?? 0;
      replacementCount += ct.basis.total.replacement?.count ?? 0;
      tMissing += ct.total.missingPricing;
      tConversion += ct.total.missingConversion ?? 0;
      tUnknown += ct.total.unknownValuation ?? 0;
      tMisc += ct.total.miscNoPrice;
      totalInstalledValuation += ct.installed?.totalValuation ?? 0;
      totalInstalledItemCount += ct.installed?.totalItemCount ?? 0;
      totalContainerValuation += ct.container?.totalValuation ?? 0;
      totalContainerItemCount += ct.container?.totalItemCount ?? 0;
    }
    visiting.delete(id);
    const v: Rollup = {
      basis: {
        direct: {
          receipt: d.receipt,
          averagePaid: d.averagePaid,
          kitShare: d.kitShare,
          ...(d.replacementCount
            ? {
                replacement: {
                  value: round2(d.replacement),
                  count: d.replacementCount,
                },
              }
            : {}),
        },
        total: {
          receipt: tReceipt,
          averagePaid: tAveragePaid,
          kitShare: tKitShare,
          ...(replacementCount
            ? {
                replacement: {
                  value: round2(replacement),
                  count: replacementCount,
                },
              }
            : {}),
        },
      },
      directValuation: round2(d.valuation),
      totalValuation: round2(totalValuation),
      directItemCount: d.itemCount,
      totalItemCount,
      direct: {
        priced: d.priced,
        missingPricing: d.missingPricing,
        missingConversion: d.missingConversion,
        unknownValuation: d.unknownValuation,
        miscNoPrice: d.miscNoPrice,
      },
      total: {
        priced: tPriced,
        missingPricing: tMissing,
        missingConversion: tConversion,
        unknownValuation: tUnknown,
        miscNoPrice: tMisc,
      },
      installed: {
        directValuation: round2(d.installedValuation),
        totalValuation: round2(totalInstalledValuation),
        directItemCount: d.installedItemCount,
        totalItemCount: totalInstalledItemCount,
      },
      container: {
        directValuation: round2(d.containerValuation),
        totalValuation: round2(totalContainerValuation),
        directItemCount: d.containerItemCount,
        totalItemCount: totalContainerItemCount,
      },
    };
    if (!cyclic) acyclicMemo.set(id, v);
    return { rollup: v, cyclic };
  };
  for (const l of locations) rollups.set(l.id, computeTotal(l.id).rollup);
  return rollups;
}
