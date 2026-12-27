import type {
  CatalogCells,
  CatalogTableColumn,
} from "@cubby/schemas/catalog-table";
import { sql } from "drizzle-orm";

import { SIZE_COLUMN_KEY } from "./catalog-tables-plan";
import { inputsHashSql } from "./product-groups";

/** Read only cells verified against the current Product inputs (aliases p and entry). */
export const currentCatalogCellsSql = sql`CASE WHEN entry."cellsHash" = ${inputsHashSql}
  THEN coalesce(entry.cells, '{}'::jsonb) ELSE '{}'::jsonb END`;

export function catalogCellText(
  row: { cells: CatalogCells; size: string | null },
  key: string,
): string | null {
  return (
    row.cells[key]?.value.trim() ||
    (key === SIZE_COLUMN_KEY && row.size?.trim()) ||
    null
  );
}

export function resolvedCatalogSpecs(row: {
  cells: CatalogCells;
  size: string | null;
  columns: readonly CatalogTableColumn[];
}): Record<string, string> | undefined {
  const specs = row.columns.flatMap(({ key, label }) => {
    const value = catalogCellText(row, key);
    return value ? [[label, value] as const] : [];
  });
  return specs.length ? Object.fromEntries(specs) : undefined;
}
