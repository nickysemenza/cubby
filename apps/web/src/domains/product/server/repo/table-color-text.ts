import {
  catalogCellsSchema,
  catalogTableColumnSchema,
} from "@cubby/schemas/catalog-table";
import {
  productId,
  type ProductId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { productGroupFacts } from "@cubby/schemas/product-group";
import {
  productRatingProfileKey,
  ratingProfileFor,
} from "@cubby/schemas/product-rating-profiles";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import {
  catalogCellText,
  catalogColumnsWithAttributes,
  currentCatalogCellsSql,
} from "./catalog-table-cells";
import { isColorColumn } from "./catalog-table-finalize";
import { readProductGroupFacts } from "./product-group-facts";

const tableRow = z.object({
  id: productId,
  name: z.string(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  facts: productGroupFacts,
  cells: catalogCellsSchema,
  columns: z.array(catalogTableColumnSchema),
  ratingProfile: productRatingProfileKey.nullable(),
});

type TableColorTextScope =
  | readonly ProductId[]
  | { readonly brandId?: VendorId | null };

const NAME_COLOR_PREFIX_PATTERN = String.raw`\mcolou?r(?:way)?\s*:`;

/**
 * The color text a product table shows for Products whose own color is blank:
 * the one their name states, then their table's Color cell.
 */
export async function loadTableColorText(
  db: Database,
  scope?: TableColorTextScope,
): Promise<Map<ProductId, string>> {
  const ids = Array.isArray(scope) ? scope : undefined;
  if (ids && !ids.length) return new Map();
  const brandFilter =
    scope && !Array.isArray(scope) && "brandId" in scope
      ? scope.brandId
        ? sql`AND p."brandId" = ${scope.brandId}`
        : sql`AND p."brandId" IS NULL`
      : sql``;
  const targetFilter = ids
    ? sql`AND p.id = ANY(${uuidArrayParam([...ids])})`
    : sql`AND (
        entry."productId" IS NOT NULL
        OR (p.attributes IS NOT NULL AND p.attributes <> '{}'::jsonb)
        OR p.name ~* ${NAME_COLOR_PREFIX_PATTERN}
      )`;
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.name, p.size, p.color, coalesce(entry.facts, '{}'::jsonb) AS facts,
      ${currentCatalogCellsSql} AS cells, coalesce(tbl.columns, '[]'::jsonb) AS columns,
      ${effectiveFieldSql("productCategory", "ratingProfile", "cat")} AS "ratingProfile"
    FROM "Product" p
    LEFT JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
    LEFT JOIN "ProductCategory" cat ON cat.id = p."categoryId" AND ${notDeleted("cat")}
    LEFT JOIN "CatalogTable" tbl ON tbl.id = entry."tableId" AND tbl."categoryId" = cat.id
    WHERE ${notDeleted("p")}
      AND btrim(coalesce(p.color, '')) = ''
      ${brandFilter}
      ${targetFilter}`);
  return new Map(
    z
      .array(tableRow)
      .parse(rows)
      .flatMap((row) => {
        const columns = catalogColumnsWithAttributes(
          row.columns,
          [row],
          ratingProfileFor(row.ratingProfile),
        );
        const text =
          readProductGroupFacts(row).color?.value ||
          columns
            .filter(isColorColumn)
            .map(({ key }) => catalogCellText(row, key))
            .find(Boolean);
        return text ? [[row.id, text] as const] : [];
      }),
  );
}
