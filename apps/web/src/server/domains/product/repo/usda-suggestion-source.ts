import type { ProductId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import {
  productBrandNameSql,
  productBrandCodeSql,
} from "~/server/db/computed/product-brand-sql";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { product } from "~/server/db/schema";
import { loadAllGtins } from "~/server/domains/product/repo/gtin";

/**
 * What identifies a Product to USDA: its name, brandName, current food
 * link, and every live barcode (primary first).
 */
export const getProductUsdaSuggestionSource = async (
  db: Database,
  id: ProductId,
) => {
  const row = await getRelationalDb(db).query.product.findFirst({
    extras: {
      brandName: (table: PgTable) =>
        relationalSql(
          table,
          productBrandNameSql(product.brandId).as("brandName"),
        ),
      brandCode: (table: PgTable) =>
        relationalSql(
          table,
          productBrandCodeSql(product.brandId).as("brandCode"),
        ),
    },
    where: {
      RAW: (table: PgTable) =>
        relationalSql(table, and(eq(product.id, id), notDeleted(product))),
    },
    columns: { name: true, fdc_id: true },
  });
  if (!row) return null;
  const gtins = (await loadAllGtins(db, [id])).get(id) ?? [];
  return { ...row, gtins };
};
