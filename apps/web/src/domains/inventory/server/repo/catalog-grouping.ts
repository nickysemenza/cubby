import { catalogTableColumnSchema } from "@cubby/schemas/catalog-table";
import { listGroupByDimensionsSchema } from "@cubby/schemas/pagination";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  inventoryCatalogCategory,
  inventoryCatalogChoices,
  inventoryCatalogSpecKey,
  isInventoryCatalogGroup,
} from "~/domains/inventory/catalog-grouping";
import { currentCatalogCellsSql } from "~/domains/product/server/repo/catalog-table-cells";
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
import { hierarchyDescendantsSql } from "~/server/generic/list/repo/hierarchy";

const catalogTableRows = z.array(
  z.object({ id: z.uuid(), columns: z.array(catalogTableColumnSchema) }),
);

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

      const selected = sql`(SELECT id FROM "ProductCategory"
        WHERE shortcode = ${category} AND ${notDeleted("ProductCategory")})`;
      const categories =
        filters.includeSubProductCategories === false
          ? selected
          : hierarchyDescendantsSql("productCategory", selected);
      const { rows } = await repositoryQueries(db).execute<
        Record<string, unknown>
      >(
        sql`SELECT id, columns FROM "CatalogTable"
          WHERE "categoryId" IN ${categories} ORDER BY position, id`,
      );
      const tables = catalogTableRows.parse(rows);
      const choices = inventoryCatalogChoices(tables);
      const groups = new Map<string, ListGroupSql>();
      for (const dimension of dimensions) {
        const choice = choices.find(({ key }) => key === dimension.key);
        if (!choice || dimension.level || dimension.bucket)
          return fail(
            `Unknown catalog grouping field "${dimension.key}" in this category.`,
          );

        const columnsByTable = Object.fromEntries(
          tables.flatMap(({ id, columns }) => {
            const column = columns.find(
              (item) => inventoryCatalogSpecKey(item) === choice.key,
            );
            return column ? [[id, column] as const] : [];
          }),
        );
        const spec = sql`(${JSON.stringify(columnsByTable)}::jsonb -> ct.id::text)`;
        const column = sql`(${spec} ->> 'key')`;
        const cell = sql`(${currentCatalogCellsSql}) -> ${column} ->> 'value'`;
        const normalized = sql`nullif(regexp_replace(${cell}, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '')`;
        const size = sql`CASE WHEN ${column} = ${SIZE_COLUMN_KEY} AND entry."cellsHash" = ${inputsHashSql}
          THEN nullif(btrim(p.size), '') END`;
        const label = sql`(
        SELECT coalesce(${normalized}, ${size})
        FROM "Product" p
        JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
        JOIN "CatalogTable" ct ON ct.id = entry."tableId" AND ct."categoryId" = p."categoryId"
        WHERE p.id = ${inventoryEntry.productId}
          AND ${notDeleted("p")}
          AND ct.columns @> jsonb_build_array(${spec})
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
