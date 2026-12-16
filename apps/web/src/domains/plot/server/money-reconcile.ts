import {
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";

export const DIRECT_PARENT_BUCKET = "__direct_parent__";
export const OTHER_BUCKET = "__other__";
export const UNATTRIBUTED_VENDOR_BUCKET = "__unattributed_vendor__";

const RESERVED_BUCKETS = new Set<string>([
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
  DIRECT_PARENT_BUCKET,
  UNATTRIBUTED_VENDOR_BUCKET,
]);

export interface CategoryBucketInput {
  key: string;
  label: string;
  emoji: string | null;
  drillFilter: Record<string, string> | null;
  /** Integer cents aligned to the time spine buckets. */
  valuesCents: number[];
  /** Distinct expense count across the window (never subtracted for Other). */
  count: number;
  unpricedCount: number;
}

export interface ReconciledCategorySeries {
  key: string;
  label: string;
  emoji: string | null;
  drillFilter: Record<string, string> | null;
  valuesCents: number[];
  totalCents: number;
  count: number | null;
  unpricedCount: number;
  isRemainder: boolean;
  isUnresolved: boolean;
}

/**
 * Reconcile a grouped spending series into Top-N named categories + exact
 * `Other` + reserved unresolved buckets (`uncategorized`, `unclassified`) and
 * optional `__direct_parent__`.
 *
 * Invariants:
 * - Named categories are ranked ONCE across the entire selected window by
 *   `Math.abs(totalNetCents)` descending.
 * - `uncategorized`, `unclassified`, and `__direct_parent__` are NEVER folded
 *   into `Other`.
 * - For every bucket `i`:
 *   `sum(outputSeries.valuesCents[i]) === bucketTotalsCents[i]` (exact integer cents).
 * - Distinct expense counts are NEVER subtracted across overlapping shares, so
 *   synthesized `Other` carries `count: null`.
 */
export function reconcileTopNCategories(input: {
  categories: readonly CategoryBucketInput[];
  bucketTotalsCents: readonly number[];
  topN: number;
}): {
  series: ReconciledCategorySeries[];
  positiveGrossTotalCents: number;
} {
  const { categories, bucketTotalsCents, topN } = input;
  const bucketCount = bucketTotalsCents.length;

  const named: Array<CategoryBucketInput & { totalCents: number }> = [];
  const reserved: Array<CategoryBucketInput & { totalCents: number }> = [];

  for (const cat of categories) {
    const totalCents = cat.valuesCents.reduce((sum, v) => sum + v, 0);
    if (totalCents === 0 && cat.valuesCents.every((v) => v === 0)) continue;
    if (RESERVED_BUCKETS.has(cat.key)) {
      reserved.push({ ...cat, totalCents });
    } else {
      named.push({ ...cat, totalCents });
    }
  }

  named.sort(
    (a, b) =>
      Math.abs(b.totalCents) - Math.abs(a.totalCents) ||
      a.key.localeCompare(b.key),
  );

  const keptNamed = named.slice(0, topN);
  const foldedNamed = named.slice(topN);

  const series: ReconciledCategorySeries[] = keptNamed.map((cat) => ({
    key: cat.key,
    label: cat.label,
    emoji: cat.emoji,
    drillFilter: cat.drillFilter,
    valuesCents: [...cat.valuesCents],
    totalCents: cat.totalCents,
    count: cat.count,
    unpricedCount: cat.unpricedCount,
    isRemainder: false,
    isUnresolved: false,
  }));

  // Direct parent stays explicit right after top named children.
  const directParent = reserved.find((r) => r.key === DIRECT_PARENT_BUCKET);
  if (directParent) {
    series.push({
      key: directParent.key,
      label: directParent.label,
      emoji: directParent.emoji,
      drillFilter: directParent.drillFilter,
      valuesCents: [...directParent.valuesCents],
      totalCents: directParent.totalCents,
      count: directParent.count,
      unpricedCount: directParent.unpricedCount,
      isRemainder: false,
      isUnresolved: false,
    });
  }

  const unresolvedOrdered = [
    UNCATEGORIZED_BUCKET,
    UNCLASSIFIED_BUCKET,
    UNATTRIBUTED_VENDOR_BUCKET,
  ]
    .map((key) => reserved.find((r) => r.key === key))
    .filter(
      (r): r is CategoryBucketInput & { totalCents: number } => r != null,
    );

  // Compute exact Other per bucket = total - sum(keptNamed) - sum(reserved).
  if (foldedNamed.length > 0) {
    const otherValues = Array.from({ length: bucketCount }, (_, i) => {
      let accounted = 0;
      for (const s of series) accounted += s.valuesCents[i] ?? 0;
      for (const u of unresolvedOrdered) accounted += u.valuesCents[i] ?? 0;
      return (bucketTotalsCents[i] ?? 0) - accounted;
    });
    const otherTotal = otherValues.reduce((sum, v) => sum + v, 0);
    if (otherTotal !== 0 || otherValues.some((v) => v !== 0)) {
      series.push({
        key: OTHER_BUCKET,
        label: `Other (${foldedNamed.length})`,
        emoji: null,
        drillFilter: null,
        valuesCents: otherValues,
        totalCents: otherTotal,
        count: null,
        unpricedCount: foldedNamed.reduce((sum, c) => sum + c.unpricedCount, 0),
        isRemainder: true,
        isUnresolved: false,
      });
    }
  }

  for (const u of unresolvedOrdered) {
    series.push({
      key: u.key,
      label: u.label,
      emoji: u.emoji,
      drillFilter: u.drillFilter,
      valuesCents: [...u.valuesCents],
      totalCents: u.totalCents,
      count: u.count,
      unpricedCount: u.unpricedCount,
      isRemainder: true,
      isUnresolved: true,
    });
  }

  const positiveGrossTotalCents = series.reduce(
    (sum, s) => sum + Math.max(0, s.totalCents),
    0,
  );

  return { series, positiveGrossTotalCents };
}

/** Return gross share ratio (0..1) or null when denominator is zero/negative. */
export function positiveShareRatio(
  valueCents: number,
  positiveDenominatorCents: number,
): number | null {
  if (positiveDenominatorCents <= 0 || valueCents <= 0) return null;
  return valueCents / positiveDenominatorCents;
}
