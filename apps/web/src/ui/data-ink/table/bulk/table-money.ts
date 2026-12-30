import {
  moneySummaryForField,
  type MoneySummaryKind,
} from "@cubby/schemas/entity-fields";
import type { RowData } from "@tanstack/react-table";

import type { CubbyColumn, CubbyRow } from "../table-features";
import { mobileColumnLabel } from "../table-meta";

/**
 * How a table footer or relation heading summarizes a money column across rows.
 * Delegates to the shared `moneySummaryForField` rule exported for web and Swift.
 */
export function columnMoneySummary<TData extends RowData>(
  column: CubbyColumn<TData, unknown>,
): MoneySummaryKind {
  return moneySummaryForField(
    column.columnDef.meta?.provenance,
    column.columnDef.meta?.moneySummary,
  );
}

/** Currency projections already loaded by the table; never parse formatted text. */
export function tableMoneyTotals<TData extends RowData>(
  columns: CubbyColumn<TData, unknown>[],
  rows: CubbyRow<TData>[],
) {
  return columns.flatMap((column) => {
    const meta = column.columnDef.meta;
    if (meta?.valueKind !== "money") return [];
    const kind = columnMoneySummary(column);
    if (kind === "none") return [];
    const values = rows.flatMap((row) => {
      // Progressive lists must not invoke accessors before their projection
      // is ready (for example, Product pricing arrives after its identity).
      if (row.original == null || meta.valueUnavailable?.(row.original))
        return [];
      const value = row.getValue(column.id);
      return typeof value === "number" && Number.isFinite(value) ? [value] : [];
    });
    if (!values.length) return [];
    const sum = values.reduce((acc, value) => acc + value, 0);
    return [
      {
        columnId: column.id,
        label: mobileColumnLabel(column),
        value: kind === "avg" ? sum / values.length : sum,
        kind,
      },
    ];
  });
}
