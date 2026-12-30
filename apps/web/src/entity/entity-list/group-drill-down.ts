import {
  FILTER_NONE,
  type FilterSpecCore,
  withSubtree,
} from "@cubby/schemas/entity-definitions/list-filters";
import type {
  ListGroupBy,
  ListGroupMargin,
  ListGroupMetric,
  ListGroupSummary,
} from "@cubby/schemas/pagination";

import type { EntityMetadataSlice } from "~/entity/model/metadata-types";
import { shiftPlainDate, shiftPlainDateMonths } from "~/lib/household-date";

type ColumnFiltersState = Array<{ id: string; value: unknown }>;

type GroupingChoice = EntityMetadataSlice["listFields"]["grouping"][number];

export interface GroupDrillContext<F extends FilterSpecCore = FilterSpecCore> {
  groupBy: readonly ListGroupBy[] | undefined;
  grouping: readonly GroupingChoice[];
  fields: readonly F[];
  groups: readonly ListGroupSummary[];
}

function resolveGroupFilter<F extends FilterSpecCore>(
  context: GroupDrillContext<F>,
  depth: number,
  key: string,
  findSummary: (
    groups: readonly ListGroupSummary[],
  ) => ListGroupSummary | undefined,
  allowBucket: boolean,
) {
  const dimension = context.groupBy?.[depth];
  const choice = context.grouping.find((entry) => entry.key === dimension?.key);
  const filter = !allowBucket && dimension?.bucket ? null : choice?.filter;
  const spec = filter
    ? context.fields.find((entry) => entry.columnId === filter.columnId)
    : undefined;
  if (!filter || !spec || (key === FILTER_NONE && !filter.noValue))
    return undefined;
  const summary = findSummary(context.groups);
  if (
    dimension?.level !== undefined &&
    !spec.subtree &&
    summary?.subtree !== false
  )
    return undefined;
  return { dimension, choice, filter, spec, summary };
}

/**
 * The column filters that select exactly one group path's records, or
 * undefined when a dimension cannot be filtered: a choice
 * without a filter mapping, or "no value" where its filter has none. Grouped
 * sections and Pivot cells share this one eligibility rule.
 */
export function groupPathFilters(
  context: GroupDrillContext<FilterSpecCore>,
  path: readonly string[],
): ColumnFiltersState | undefined {
  let filters: ColumnFiltersState = [];
  for (const [depth, key] of path.entries()) {
    const prefix = JSON.stringify(path.slice(0, depth + 1));
    const resolved = resolveGroupFilter(
      context,
      depth,
      key,
      (groups) => groups.find((entry) => entry.key === prefix),
      true,
    );
    if (!resolved) return undefined;
    const { dimension, choice, filter, spec, summary } = resolved;
    // A hierarchy value matches its subtree; a section counting only the
    // value itself narrows to it exactly.
    let value: string | string[];
    if (choice?.dateKind) {
      if (spec.kind !== "range" || !spec.range) return undefined;
      if (key === FILTER_NONE) {
        if (!spec.range.presence) return undefined;
        value = "none";
      } else {
        const bucket = dimension?.bucket ?? "day";
        const next =
          bucket === "day" || bucket === "week"
            ? shiftPlainDate(key, bucket === "day" ? 1 : 7)
            : shiftPlainDateMonths(
                key,
                bucket === "month" ? 1 : bucket === "quarter" ? 3 : 12,
              );
        // Range predicates own household-local timestamp boundaries; keep the
        // bucket as calendar days, including DST and leap-day transitions.
        value = `${key}..${shiftPlainDate(next, -1)}`;
      }
    } else if (spec.kind === "boolean") {
      if (key === FILTER_NONE && spec.nullable) value = FILTER_NONE;
      else {
        if (key !== "true" && key !== "false") return undefined;
        value = key;
      }
    } else if (spec.kind === "presence") {
      if (key !== "true" && key !== "false") return undefined;
      value = key === "true" ? "has" : "none";
    } else {
      value = spec.subtree
        ? withSubtree(
            [key],
            summary?.subtree === true,
            spec.subtreeDefault !== false,
          )
        : [key];
    }
    filters = [
      ...filters.filter(({ id }) => id !== filter.columnId),
      { id: filter.columnId, value },
    ];
  }
  return filters;
}

/** Replace each drilled column's filter, keeping the member's other filters. */
export const withGroupFilters = (
  previous: ColumnFiltersState,
  drilled: ColumnFiltersState,
): ColumnFiltersState => [
  ...previous.filter(({ id }) => !drilled.some((entry) => entry.id === id)),
  ...drilled,
];

/**
 * The grouping after drilling into `path`: each hierarchy dimension the path
 * fixes to a node whose section counts its subtree moves one level deeper, so
 * the drilled section opens onto its children. Undefined when no dimension
 * can deepen (a flat value, "no value", a leaf node or the deepest level).
 */
export function drilledGroupBy(
  context: GroupDrillContext,
  path: readonly string[],
): ListGroupBy[] | undefined {
  const dimensions = [...(context.groupBy ?? [])];
  let deepened = false;
  for (const [depth, key] of path.entries()) {
    const dimension = dimensions[depth];
    if (dimension?.level === undefined || key === FILTER_NONE) continue;
    const choice = context.grouping.find(
      (entry) => entry.key === dimension.key,
    );
    const summary = context.groups.find(
      (entry) => entry.key === JSON.stringify(path.slice(0, depth + 1)),
    );
    if (
      !choice ||
      dimension.level >= choice.levels ||
      summary?.subtree !== true
    )
      continue;
    dimensions[depth] = { ...dimension, level: dimension.level + 1 };
    deepened = true;
  }
  return deepened ? dimensions : undefined;
}

/**
 * One drill into a hierarchy section: the grouping and the drilled columns'
 * filter values before it, so Back restores exactly those and keeps every
 * other filter the member set since.
 */
export interface GroupDrillStep {
  /** The drilled section's label, for the Back control. */
  label: string;
  previousGroupBy: readonly ListGroupBy[];
  groupBy: readonly ListGroupBy[];
  previousFilters: readonly { id: string; value: unknown }[];
}

/** The drill step `drilled` records over the filters it replaces. */
export const groupDrillStep = (
  label: string,
  previousGroupBy: readonly ListGroupBy[],
  groupBy: readonly ListGroupBy[],
  previous: ColumnFiltersState,
  drilled: ColumnFiltersState,
): GroupDrillStep => ({
  label,
  previousGroupBy,
  groupBy,
  previousFilters: drilled.map(({ id }) => ({
    id,
    value: previous.find((entry) => entry.id === id)?.value,
  })),
});

/** Restore a drill step's columns, keeping every other current filter. */
export const withoutGroupDrill = (
  current: ColumnFiltersState,
  step: GroupDrillStep,
): ColumnFiltersState => [
  ...current.filter(
    ({ id }) => !step.previousFilters.some((entry) => entry.id === id),
  ),
  ...step.previousFilters.flatMap(({ id, value }) =>
    value === undefined ? [] : [{ id, value }],
  ),
];

/** The root-level section's exact record-exclusion filter. */
export function groupRootField<F extends FilterSpecCore = FilterSpecCore>(
  context: GroupDrillContext<F>,
  key: string,
) {
  const resolved = resolveGroupFilter(
    context,
    0,
    key,
    (groups) =>
      groups.find((entry) => entry.path.length === 1 && entry.path[0] === key),
    false,
  );
  return resolved
    ? { filter: resolved.filter, spec: resolved.spec, key }
    : undefined;
}

/** A grouped list's full-population summaries, for layouts that draw no rows. */
export interface GroupSummaryModel {
  metrics?: Record<string, ListGroupMetric>;
  groupBy: readonly ListGroupBy[];
  groups: readonly ListGroupSummary[];
  margins: readonly ListGroupMargin[];
  /** Distinct records under the current filters. */
  totalCount: number | undefined;
  /** The filters one path selects, or undefined when it cannot drill. */
  drillFilters: (path: readonly string[]) => ColumnFiltersState | undefined;
  /** Apply those filters to the list; the caller switches the layout. */
  drill: (path: readonly string[]) => void;
}

/** Undo the latest hierarchy drill while the grouping it opened is current. */
export interface GroupDrillBack {
  /** The drilled section's label. */
  label: string;
  onBack: () => void;
}
