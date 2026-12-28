import type { PlotDrillTarget } from "@cubby/schemas/plot";

/** A clicked bucket's civil span, narrowing a drill target to that period. */
export interface PlotDrillRange {
  start: string;
  end: string;
}

/**
 * The drill target's filters in list column-filter vocabulary (`{ id, value }`
 * with string values). A clicked bucket replaces the target's date filter with
 * that bucket's `from..to` range bounds.
 */
export function drillListFilters(
  drill: PlotDrillTarget,
  range?: PlotDrillRange | null,
): Array<{ id: string; value: string | string[] }> {
  const dateId = range ? drill.dateFilterId : undefined;
  const filters = drill.filters
    .filter((filter) => filter.id !== dateId)
    .map((filter) => ({
      id: filter.id,
      value:
        typeof filter.value === "boolean"
          ? String(filter.value)
          : typeof filter.value === "string"
            ? filter.value
            : [...filter.value],
    }));
  if (range && dateId) {
    filters.push({ id: dateId, value: `${range.start}..${range.end}` });
  }
  return filters;
}
