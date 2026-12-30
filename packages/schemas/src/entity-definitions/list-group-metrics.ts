/**
 * The grouped list reader's metric roster (`list.metrics`): every key of a
 * `totals` entry with `group`, then each rail field declared `total: "sum"` or
 * `"avg"`, once each. The manifest compiler validates the roster as scalar SQL
 * values, so a grouped rail column reuses the reader's per-group aggregates
 * (`readGroupedQuery`) with no new request input.
 */
export const listGroupMetricKeys = (
  totals: readonly {
    readonly keys: readonly string[];
    readonly group: boolean;
  }[],
  rail: readonly {
    readonly field: string;
    readonly total?: "sum" | "avg";
  }[] = [],
): string[] => [
  ...new Set([
    ...totals.flatMap((total) => (total.group ? total.keys : [])),
    ...rail.flatMap((column) =>
      column.total === "sum" || column.total === "avg" ? [column.field] : [],
    ),
  ]),
];
