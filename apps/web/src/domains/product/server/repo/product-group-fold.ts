/**
 * Product-group folding SQL for the opt-in web Products list read.
 *
 * A group is live Products sharing a non-null `(brandId, groupKey)` in
 * `ProductCatalogEntry`. Ungrouped Products (no brand or null groupKey) keep
 * their own id as their fold key and stay ordinary rows.
 */
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { product } from "~/server/db/schema";
import type { ListFoldConfig } from "~/server/generic/list/repo/list";

const leaderGroupSchema = z.object({
  brandId: z.uuid(),
  groupKey: z.uuid(),
});

const normalizedFactSql = (alias: string, key: string): SQL =>
  sql`lower(btrim(coalesce(${sql.identifier(alias)}.facts->${key}->>'value', '')))`;

export const productGroupFoldConfig: ListFoldConfig = {
  table: (alias) => sql`"ProductCatalogEntry" ${sql.identifier(alias)}`,
  on: (alias) => sql`${sql.identifier(alias)}."productId" = ${product.id}`,
  partitionBrand: (alias) =>
    sql`CASE WHEN ${product.brandId} IS NOT NULL AND ${sql.identifier(alias)}."groupKey" IS NOT NULL THEN ${product.brandId} END`,
  partitionKey: (alias) =>
    sql`CASE WHEN ${product.brandId} IS NOT NULL AND ${sql.identifier(alias)}."groupKey" IS NOT NULL THEN ${sql.identifier(alias)}."groupKey" ELSE ${product.id} END`,
  sizeDiffFields: (alias) => [
    normalizedFactSql(alias, "amount"),
    normalizedFactSql(alias, "count"),
    normalizedFactSql(alias, "size"),
  ],
  nonSizeDiffFields: (alias) => [
    normalizedFactSql(alias, "color"),
    normalizedFactSql(alias, "flavor"),
  ],
  membersWhere: async (
    db: Database | DrizzleTransaction,
    leaderCode: string,
  ): Promise<SQL | null> => {
    const normalizedCode = leaderCode.trim().toUpperCase();
    const { rows } = await unwrapDb(db).execute<Record<string, unknown>>(sql`
      SELECT p."brandId", entry."groupKey"
      FROM "Product" p
      JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
      WHERE p.shortcode = ${normalizedCode}
        AND ${notDeleted("p")}
        AND p."brandId" IS NOT NULL
        AND entry."groupKey" IS NOT NULL
      LIMIT 1
    `);
    const parsed = leaderGroupSchema.safeParse(rows[0]);
    if (!parsed.success) return null;
    const { brandId, groupKey } = parsed.data;
    return sql`(${product.brandId} = ${brandId}::uuid AND EXISTS (
      SELECT 1 FROM "ProductCatalogEntry" fold_member
      WHERE fold_member."productId" = ${product.id}
        AND fold_member."groupKey" = ${groupKey}::uuid
    ))`;
  },
};
