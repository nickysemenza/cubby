import type { PlotDrillTarget, PlotSeriesOut } from "@cubby/schemas/plot";

import { pairCompareValues } from "./spine";
import { plotSeries, sumNumbers, type PlotSourceContext } from "./types";

export const OTHER_BUCKET = "__other__";
export const ROLLUP_BUCKET = "__rollup__";

export interface BucketedFactGroup {
  key: string;
  label: string;
  values: number[];
  total?: number;
  count: number | null;
  emoji?: string | null;
  drill?: PlotDrillTarget | null;
  meta?: PlotSeriesOut["meta"];
  resolution?: "unresolved";
  directParent?: boolean;
}

export interface BucketedFacts {
  groups: readonly BucketedFactGroup[];
  bucketTotals: number[];
  total?: number;
  count: number | null;
  drill?: PlotDrillTarget | null;
  meta?: PlotSeriesOut["meta"];
}

type Reconciliation = "exact" | "sum";

const groupTotal = (g: BucketedFactGroup) => g.total ?? sumNumbers(g.values);
const hasValue = (values: readonly number[]) =>
  values.some((value) => value !== 0);
const reserved = (g: BucketedFactGroup) =>
  g.directParent || g.resolution === "unresolved";

function remainder(
  facts: BucketedFacts,
  kept: ReadonlySet<string>,
  reconcile: Reconciliation,
) {
  const shown = facts.groups.filter((g) => kept.has(g.key));
  const folded = facts.groups.filter((g) => !kept.has(g.key));
  const values = facts.bucketTotals.map((total, i) =>
    reconcile === "exact"
      ? total - shown.reduce((sum, g) => sum + (g.values[i] ?? 0), 0)
      : folded.reduce((sum, g) => sum + (g.values[i] ?? 0), 0),
  );
  return { values, folded };
}

function combinedMeta(
  groups: readonly BucketedFactGroup[],
): PlotSeriesOut["meta"] {
  const meta: NonNullable<PlotSeriesOut["meta"]> = {};
  for (const key of ["grossCents", "creditsCents", "unpricedCount"] as const) {
    for (const group of groups) {
      const value = group.meta?.[key];
      if (value !== undefined) meta[key] = (meta[key] ?? 0) + value;
    }
  }
  return Object.keys(meta).length ? meta : undefined;
}

/** Fix membership from the current window and use it for both periods. */
export function foldBucketedFacts(
  current: BucketedFacts,
  previous: BucketedFacts | null,
  topN: number,
  reconcile: Reconciliation,
) {
  const named = current.groups
    .filter((g) => !reserved(g) && hasValue(g.values))
    .sort(
      (a, b) =>
        Math.abs(groupTotal(b)) - Math.abs(groupTotal(a)) ||
        a.key.localeCompare(b.key),
    );
  const currentByKey = new Map(current.groups.map((g) => [g.key, g]));
  const previousByKey = new Map(previous?.groups.map((g) => [g.key, g]));
  const reservedKeys = new Set(
    [...current.groups, ...(previous?.groups ?? [])]
      .filter(reserved)
      .map((g) => g.key),
  );
  const empty = current.bucketTotals.map(() => 0);
  const reservedGroups = [...reservedKeys].map((key) => {
    const group = currentByKey.get(key);
    if (group) return group;
    return {
      ...previousByKey.get(key)!,
      values: empty,
      count: 0,
      total: 0,
      meta: undefined,
    };
  });

  const kept = [
    ...named.slice(0, topN),
    ...reservedGroups.filter((g) => g.directParent),
  ];
  const unresolved = reservedGroups.filter((g) => !g.directParent);
  const keptKeys = new Set([...kept, ...unresolved].map((g) => g.key));
  const other = remainder(current, keptKeys, reconcile);
  const priorOther = previous ? remainder(previous, keptKeys, reconcile) : null;
  const foldedCount = Math.max(0, named.length - topN);
  const hasCurrentOther =
    hasValue(other.values) || (reconcile === "sum" && foldedCount > 0);
  const hasOther =
    hasCurrentOther || (priorOther !== null && hasValue(priorOther.values));
  const otherGroup: BucketedFactGroup = {
    key: OTHER_BUCKET,
    label:
      foldedCount > 0
        ? `Other (${foldedCount})`
        : hasCurrentOther
          ? "Other"
          : "Other (prior only)",
    values: other.values,
    count:
      reconcile === "exact" ||
      other.folded.some((group) => group.count === null)
        ? null
        : other.folded.reduce((sum, group) => sum + (group.count ?? 0), 0),
    meta: combinedMeta(other.folded),
  };
  return [...kept, ...(hasOther ? [otherGroup] : []), ...unresolved].map(
    (group) => {
      const match = previousByKey.get(group.key);
      const priorValues = previous
        ? group.key === OTHER_BUCKET
          ? priorOther!.values
          : (match?.values ?? previous.bucketTotals.map(() => 0))
        : null;
      return {
        group,
        total: groupTotal(group),
        compareValues: priorValues
          ? pairCompareValues(priorValues, current.bucketTotals.length)
          : null,
        compareTotal: priorValues
          ? (match?.total ?? sumNumbers(priorValues))
          : null,
      };
    },
  );
}

export function foldSeries(
  ctx: PlotSourceContext,
  current: BucketedFacts,
  {
    previous = null,
    reconcile = "sum",
    emitRollup = false,
    semanticTone = null,
  }: {
    previous?: BucketedFacts | null;
    reconcile?: Reconciliation;
    emitRollup?: boolean;
    semanticTone?: PlotSeriesOut["semanticTone"];
  } = {},
): PlotSeriesOut[] {
  const grouped = Boolean(ctx.request.groupBy);
  const summary = plotSeries(ctx, {
    values: current.bucketTotals,
    compareValues: previous
      ? pairCompareValues(previous.bucketTotals, current.bucketTotals.length)
      : null,
    total: current.total ?? sumNumbers(current.bucketTotals),
    compareTotal: previous
      ? (previous.total ?? sumNumbers(previous.bucketTotals))
      : null,
    count: current.count,
    drill: current.drill ?? null,
    semanticTone,
    meta: current.meta,
  });
  if (!grouped) return [summary];

  const folded = foldBucketedFacts(
    current,
    previous,
    ctx.request.topN ?? 7,
    reconcile,
  );
  const positiveShareDenominatorCents = folded.reduce(
    (sum, item) => sum + Math.max(0, item.total),
    0,
  );
  let rank = 0;
  const series = folded.map(({ group, total, compareValues, compareTotal }) => {
    const role =
      group.key === OTHER_BUCKET
        ? "other"
        : group.resolution === "unresolved"
          ? "unresolved"
          : "named";
    return plotSeries(ctx, {
      id: `${ctx.requestId}:${group.key}`,
      role,
      rank: role === "named" ? rank++ : 0,
      label: group.label,
      breakdownKey: group.key,
      breakdownLabel: group.label,
      emoji: group.emoji ?? null,
      drill: group.drill ?? null,
      values: group.values,
      count: group.count,
      total,
      compareValues,
      compareTotal,
      semanticTone,
      meta:
        reconcile === "exact"
          ? { ...group.meta, positiveShareDenominatorCents }
          : group.meta,
    });
  });
  if (emitRollup && ctx.descriptor.additive) {
    series.push({
      ...summary,
      id: `${ctx.requestId}:${ROLLUP_BUCKET}`,
      role: "rollup",
      rank: 0,
      breakdownKey: ROLLUP_BUCKET,
      breakdownLabel: "Total",
      meta:
        reconcile === "exact"
          ? { ...summary.meta, positiveShareDenominatorCents }
          : summary.meta,
    });
  }
  return series;
}
