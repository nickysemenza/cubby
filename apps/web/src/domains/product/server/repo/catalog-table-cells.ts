import type {
  CatalogCells,
  CatalogTableColumn,
} from "@cubby/schemas/catalog-table";
import {
  attributeLabel,
  type ProductRatingProfile,
} from "@cubby/schemas/product-rating-profiles";
import { sql } from "drizzle-orm";
import { uniqBy } from "es-toolkit";

import { SIZE_COLUMN_KEY } from "./catalog-tables-plan";
import { isMassOrCountMeasure } from "./product-group-facts";
import { inputsHashSql } from "./product-groups";

const STATED: CatalogCells[string]["from"] = "attributes";

/**
 * Cells verified against the current Product inputs, under the attributes the
 * Product states itself, which no rebuild can change (aliases p and entry).
 */
export const currentCatalogCellsSql = sql`(CASE WHEN entry."cellsHash" = ${inputsHashSql}
  THEN coalesce(entry.cells, '{}'::jsonb) ELSE '{}'::jsonb END
  || coalesce((SELECT jsonb_object_agg(stated.key, jsonb_build_object('value', stated.value, 'from', ${STATED}::text))
    FROM jsonb_each_text(p.attributes) stated), '{}'::jsonb))`;

/** A table's columns, then attributes its category or Products add to them. */
export const catalogColumnsWithAttributes = (
  columns: readonly CatalogTableColumn[],
  rows: readonly { cells: CatalogCells }[],
  profile: ProductRatingProfile,
): CatalogTableColumn[] =>
  uniqBy(
    [
      ...columns,
      ...profile.fields.map(({ key, label, kind }) => ({ key, label, kind })),
      ...rows.flatMap(({ cells }) =>
        Object.entries(cells).flatMap(([key, { from }]) =>
          from === STATED
            ? [
                {
                  key,
                  label: attributeLabel(key, profile),
                  kind: "text" as const,
                },
              ]
            : [],
        ),
      ),
    ],
    ({ key }) => key,
  );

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
    if (
      !value ||
      (label.trim().toLowerCase() === "size" && isMassOrCountMeasure(value))
    )
      return [];
    return [[label, value] as const];
  });
  return specs.length ? Object.fromEntries(specs) : undefined;
}
