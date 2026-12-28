import type { EntityRef } from "@cubby/schemas/entity";
import type { RowData } from "@tanstack/react-table";

import type { CubbyColumnMeta } from "./table-meta";

interface EntityMediaColumn<TItem> {
  columnDef: { meta?: CubbyColumnMeta<TItem> };
}

interface EntityMediaRow<TItem> {
  original: TItem;
}

/** Collect each visible column's public refs once, at the table boundary. */
export function collectTableEntityMediaRefs<TItem extends RowData>(
  columns: readonly EntityMediaColumn<TItem>[],
  rows: readonly EntityMediaRow<TItem>[],
): EntityRef[] {
  return columns.flatMap((column) => {
    const resolveRefs = column.columnDef.meta?.entityRefs;
    return resolveRefs ? rows.flatMap((row) => resolveRefs(row.original)) : [];
  });
}
