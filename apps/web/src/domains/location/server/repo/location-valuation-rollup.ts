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

type LocationValuationEntry = {
  locationId: LocationId;
  valuation: number | null;
  replacementValue?: number | null;
  valuationBasis?: InventoryValuationBasis | null;
  valuationGap?: "price" | "conversion" | "unknown";
  placement?: "stock" | "installed";
  productName: string;
};

type LocationRollupNode = {
  id: LocationId;
  parentId: LocationId | null;
  /** Effective price of the SKU this location IS, when it is one. */
  productPrice?: number | null;
};

type LocationRollupResult = LocationValuation & {
  basis: LocationValuationBasisEvidence;
};

function getOrCreateAgg(
  map: Map<LocationId, DirectAgg>,
  id: LocationId,
): DirectAgg {
  let agg = map.get(id);
  if (!agg) {
    agg = emptyAgg();
    map.set(id, agg);
  }
  return agg;
}

function accumulateEntry(agg: DirectAgg, e: LocationValuationEntry): void {
  // Fixtures never reach the countable tallies, including the pricing
  // breakdown: a "missing price" nudge you cannot act on by walking to a
  // shelf is noise, and it would cap the pricing coverage meter forever.
  if (e.placement === "installed") {
    agg.installedItemCount += 1;
    if (e.valuation !== null) agg.installedValuation += e.valuation;
    return;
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
    else if (e.valuationBasis === "average_paid") agg.averagePaid += 1;
    else if (e.valuationBasis === "kit_share") agg.kitShare++;
    return;
  }
  if (e.valuationGap === "conversion") agg.missingConversion += 1;
  else if (e.valuationGap === "unknown") agg.unknownValuation += 1;
  else if (isMiscProduct(e.productName)) agg.miscNoPrice += 1;
  else agg.missingPricing += 1;
}

function buildDirectAggs(
  entries: LocationValuationEntry[],
  locations: LocationRollupNode[],
): Map<LocationId, DirectAgg> {
  const direct = new Map<LocationId, DirectAgg>();
  for (const e of entries) {
    accumulateEntry(getOrCreateAgg(direct, e.locationId), e);
  }
  // A location that IS a product contributes its own price to its PARENT's
  // container tally, never to its own: "what is on this shelf" and "what is
  // this shelf" are different questions — the same split `installed` draws.
  //
  // Home is the only top-level location and is not a Product, so every vessel
  // location has a real parent that can own this container tally.
  for (const l of locations) {
    if (!l.parentId || l.productPrice == null) continue;
    const agg = getOrCreateAgg(direct, l.parentId);
    agg.containerValuation += l.productPrice;
    agg.containerItemCount += 1;
  }
  return direct;
}

function buildChildrenByParent(
  locations: LocationRollupNode[],
): Map<LocationId, LocationId[]> {
  const childrenOf = new Map<LocationId, LocationId[]>();
  for (const l of locations) {
    if (!l.parentId) continue;
    const sibs = childrenOf.get(l.parentId);
    if (sibs) sibs.push(l.id);
    else childrenOf.set(l.parentId, [l.id]);
  }
  return childrenOf;
}

function addChildRollup(totals: DirectAgg, ct: LocationRollupResult): void {
  totals.valuation += ct.totalValuation;
  totals.itemCount += ct.totalItemCount;
  totals.priced += ct.total.priced;
  totals.receipt += ct.basis.total.receipt;
  totals.averagePaid += ct.basis.total.averagePaid;
  totals.kitShare += ct.basis.total.kitShare;
  totals.replacement += ct.basis.total.replacement?.value ?? 0;
  totals.replacementCount += ct.basis.total.replacement?.count ?? 0;
  totals.missingPricing += ct.total.missingPricing;
  totals.missingConversion += ct.total.missingConversion ?? 0;
  totals.unknownValuation += ct.total.unknownValuation ?? 0;
  totals.miscNoPrice += ct.total.miscNoPrice;
  totals.installedValuation += ct.installed?.totalValuation ?? 0;
  totals.installedItemCount += ct.installed?.totalItemCount ?? 0;
  totals.containerValuation += ct.container?.totalValuation ?? 0;
  totals.containerItemCount += ct.container?.totalItemCount ?? 0;
}

function formatBasisBucket(agg: DirectAgg) {
  return {
    receipt: agg.receipt,
    averagePaid: agg.averagePaid,
    kitShare: agg.kitShare,
    ...(agg.replacementCount
      ? {
          replacement: {
            value: round2(agg.replacement),
            count: agg.replacementCount,
          },
        }
      : {}),
  };
}

function formatRollup(d: DirectAgg, t: DirectAgg): LocationRollupResult {
  return {
    basis: {
      direct: formatBasisBucket(d),
      total: formatBasisBucket(t),
    },
    directValuation: round2(d.valuation),
    totalValuation: round2(t.valuation),
    directItemCount: d.itemCount,
    totalItemCount: t.itemCount,
    direct: {
      priced: d.priced,
      missingPricing: d.missingPricing,
      missingConversion: d.missingConversion,
      unknownValuation: d.unknownValuation,
      miscNoPrice: d.miscNoPrice,
    },
    total: {
      priced: t.priced,
      missingPricing: t.missingPricing,
      missingConversion: t.missingConversion,
      unknownValuation: t.unknownValuation,
      miscNoPrice: t.miscNoPrice,
    },
    installed: {
      directValuation: round2(d.installedValuation),
      totalValuation: round2(t.installedValuation),
      directItemCount: d.installedItemCount,
      totalItemCount: t.installedItemCount,
    },
    container: {
      directValuation: round2(d.containerValuation),
      totalValuation: round2(t.containerValuation),
      directItemCount: d.containerItemCount,
      totalItemCount: t.containerItemCount,
    },
  };
}

/**
 * Compute every location's valuation rollup from the flat inventory + location
 * lists. A computed amount, including zero, counts as priced.
 */
export function rollupLocationValuations(
  entries: LocationValuationEntry[],
  locations: LocationRollupNode[],
): Map<LocationId, LocationRollupResult> {
  const direct = buildDirectAggs(entries, locations);
  // Tree rollup: total = direct + Σ descendants (post-order, memoized).
  const childrenOf = buildChildrenByParent(locations);
  const acyclicMemo = new Map<LocationId, LocationRollupResult>();
  const rollups = new Map<LocationId, LocationRollupResult>();
  const visiting = new Set<LocationId>();

  const computeTotal = (
    id: LocationId,
  ): { rollup: LocationRollupResult; cyclic: boolean } => {
    const memo = acyclicMemo.get(id);
    if (memo) return { rollup: memo, cyclic: false };
    const d = direct.get(id) ?? emptyAgg();
    const totals: DirectAgg = { ...d };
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
      addChildRollup(totals, ct);
    }
    visiting.delete(id);
    const v = formatRollup(d, totals);
    if (!cyclic) acyclicMemo.set(id, v);
    return { rollup: v, cyclic };
  };
  for (const l of locations) rollups.set(l.id, computeTotal(l.id).rollup);
  return rollups;
}
