import { entityIdSchema } from "@cubby/schemas/identifiers";
import { listGroupByDimensionsSchema } from "@cubby/schemas/pagination";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  inventoryCatalogCategory,
  inventoryCatalogChoices,
  inventoryCatalogColumnKey,
  isInventoryCatalogGroup,
} from "~/domains/inventory/catalog-grouping";
import { currentCatalogCellsSql } from "~/domains/product/server/repo/catalog-table-cells";
import { loadCategoryTables } from "~/domains/product/server/repo/catalog-tables";
import { SIZE_COLUMN_KEY } from "~/domains/product/server/repo/catalog-tables-plan";
import { inputsHashSql } from "~/domains/product/server/repo/product-groups";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { inventoryEntry } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  listPrepare,
  type ListGroupSql,
} from "~/server/generic/list/repo/field-compiler";

const categoryRow = z.object({ id: entityIdSchema("productCategory") });

export const inventoryCatalogGrouping = {
  matches: isInventoryCatalogGroup,
  prepare: listPrepare<ReadonlyMap<string, ListGroupSql>>(
    async (db, filters) => {
      const dimensions = listGroupByDimensionsSchema
        .parse(filters.groupBy)
        .filter(({ key }) => isInventoryCatalogGroup(key));
      const category = inventoryCatalogCategory(
        filters.categoryFilter,
        filters.placementFilter,
      );
      const fail = (reason: string): never => {
        throw createAppError("LIST_GROUP_BY_FIELD_UNSUPPORTED", reason);
      };
      if (!category)
        return fail("Catalog grouping requires stock in one category.");

      const { rows } = await repositoryQueries(db).execute<
        Record<string, unknown>
      >(sql`
      SELECT id FROM "ProductCategory"
      WHERE shortcode = ${category} AND ${notDeleted("ProductCategory")}`);
      const categoryId = categoryRow.safeParse(rows[0]).data?.id;
      const tables = categoryId ? await loadCategoryTables(db, categoryId) : [];
      const choices = inventoryCatalogChoices(tables);
      const groups = new Map<string, ListGroupSql>();
      for (const dimension of dimensions) {
        const column = inventoryCatalogColumnKey(dimension.key);
        const choice = choices.find(({ key }) => key === dimension.key);
        if (!column || !choice || dimension.level || dimension.bucket)
          return fail(
            `Unknown catalog grouping field "${dimension.key}" in this category.`,
          );

        const cell = sql`(${currentCatalogCellsSql}) -> ${column}::text ->> 'value'`;
        const normalized = sql`nullif(regexp_replace(${cell}, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '')`;
        const size = sql`CASE WHEN entry."cellsHash" = ${inputsHashSql}
          THEN nullif(btrim(p.size), '') END`;
        const label = sql`(
        SELECT ${column === SIZE_COLUMN_KEY ? sql`coalesce(${normalized}, ${size})` : normalized}
        FROM "Product" p
        JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
        JOIN "CatalogTable" ct ON ct.id = entry."tableId" AND ct."categoryId" = p."categoryId"
        WHERE p.id = ${inventoryEntry.productId} AND p."categoryId" = ${categoryId}::uuid
          AND ${notDeleted("p")}
          AND ct.columns @> jsonb_build_array(jsonb_build_object('key', ${column}::text))
      )`;
        // Catalog text can equal a reserved list key. Namespace every known value.
        groups.set(choice.key, {
          choice,
          key: sql`('catalog-value:' || ${label})`,
          label,
          order: ["key"],
          subtree: null,
        });
      }
      return groups;
    },
  ),
};
