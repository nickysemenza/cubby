import { listGroupByDimensionsSchema } from "@cubby/schemas/pagination";
import { sql } from "drizzle-orm";

import {
  inventoryCatalogCategory,
  inventoryCatalogChoices,
  inventoryCatalogSpecKey,
  isInventoryCatalogGroup,
} from "~/domains/inventory/catalog-grouping";
import {
  catalogValue,
  hasCanonicalCatalogValues,
} from "~/domains/product/catalog-value";
import { currentCatalogCellsSql } from "~/domains/product/server/repo/catalog-table-cells";
import { loadCatalogGroupingTables } from "~/domains/product/server/repo/catalog-tables";
import { SIZE_COLUMN_KEY } from "~/domains/product/server/repo/catalog-tables-plan";
import { inputsHashSql } from "~/domains/product/server/repo/product-groups";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { inventoryEntry } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  listPrepare,
  type ListGroupSql,
} from "~/server/generic/list/repo/field-compiler";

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
      const tables = await loadCatalogGroupingTables(
        db,
        selected,
        filters.includeSubProductCategories !== false,
      );
      const choices = inventoryCatalogChoices(tables);
      const groups = await Promise.all(
        dimensions.map(async (dimension) => {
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
          const normalized = sql`nullif(regexp_replace(${cell}, '^[[:space:]]+|[[:space:]]+$', '', ${"g"}), '')`;
          const size = sql`CASE WHEN ${column} = ${SIZE_COLUMN_KEY} AND entry."cellsHash" = ${inputsHashSql}
          THEN nullif(btrim(p.size), '') END`;
          const source = sql`
          FROM "Product" p
          JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
          JOIN "CatalogTable" ct ON ct.id = entry."tableId" AND ct."categoryId" = p."categoryId"`;
          const valid = sql`${notDeleted("p")} AND ct.columns @> jsonb_build_array(${spec})`;
          const canonicalTableIds = Object.entries(columnsByTable)
            .filter(([, column]) => hasCanonicalCatalogValues(column.key))
            .map(([id]) => id);
          let value = normalized;
          if (canonicalTableIds.length > 0) {
            // Resolve the distinct aliases with the same rules as catalog reads.
            const { rows } = await repositoryQueries(db).execute<{
              key: string;
              text: string;
            }>(sql`
            SELECT DISTINCT ${column} AS key, ${cell} AS text
            ${source}
            WHERE ct.id = ANY(${uuidArrayParam(canonicalTableIds)})
              AND ${valid} AND ${cell} IS NOT NULL
          `);
            const aliases = new Map<string, Map<string, string>>();
            for (const { key, text } of rows) {
              const canonical = catalogValue(key, text);
              if (canonical === text) continue;
              const labels = aliases.get(key) ?? new Map<string, string>();
              labels.set(text, canonical);
              aliases.set(key, labels);
            }
            if (aliases.size > 0) {
              const lookup = Object.fromEntries(
                [...aliases].map(([key, labels]) => [
                  key,
                  Object.fromEntries(labels),
                ]),
              );
              value = sql`nullif(coalesce((${JSON.stringify(lookup)}::jsonb -> ${column}) ->> (${cell}), ${normalized}), '')`;
            }
          }
          const label = sql`(
          SELECT coalesce(${value}, ${size})
          ${source}
          WHERE p.id = ${inventoryEntry.productId} AND ${valid}
        )`;
          // Catalog text can equal a reserved list key. Namespace every known value.
          const group: ListGroupSql = {
            choice,
            key: sql`('catalog-value:' || ${label})`,
            label,
            order: ["key"],
            subtree: null,
          };
          return [choice.key, group] as const;
        }),
      );
      return new Map(groups);
    },
  ),
};
