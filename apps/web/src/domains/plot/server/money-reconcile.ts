import {
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";

import { foldBucketedFacts, OTHER_BUCKET } from "./fold";

export { OTHER_BUCKET };

export const DIRECT_PARENT_BUCKET = "__direct_parent__";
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
  const categoriesByKey = new Map(
    input.categories.map((category) => [category.key, category]),
  );
  const series: ReconciledCategorySeries[] = foldBucketedFacts(
    {
      groups: input.categories.map((category) => ({
        key: category.key,
        label: category.label,
        emoji: category.emoji,
        values: category.valuesCents,
        count: category.count,
        directParent: category.key === DIRECT_PARENT_BUCKET,
        resolution:
          RESERVED_BUCKETS.has(category.key) &&
          category.key !== DIRECT_PARENT_BUCKET
            ? "unresolved"
            : undefined,
        meta: { unpricedCount: category.unpricedCount },
      })),
      bucketTotals: [...input.bucketTotalsCents],
      count: null,
    },
    null,
    input.topN,
    "exact",
  ).map(({ group, total }) => ({
    key: group.key,
    label: group.label,
    emoji: group.emoji ?? null,
    drillFilter: categoriesByKey.get(group.key)?.drillFilter ?? null,
    valuesCents: group.values,
    totalCents: total,
    count: group.count,
    unpricedCount: group.meta?.unpricedCount ?? 0,
    isRemainder:
      group.key === OTHER_BUCKET || group.resolution === "unresolved",
    isUnresolved: group.resolution === "unresolved",
  }));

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
