/**
 * Product-group folding SQL for the opt-in web Products list read.
 *
 * A group is live Products sharing a non-null `(brandId, groupKey)` in
 * `ProductCatalogEntry` under a real maker (`Vendor.systemKey IS NULL`).
 * Ungrouped Products or Generic / Unbranded ones keep their own id as their
 * fold key and stay ordinary rows.
 */
import {
  differingGroupFactKeys,
  formatGroupMemberDiff,
  productGroupFacts,
} from "@cubby/schemas/product-group";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { namesMakerSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { product } from "~/server/db/schema";
import type { ListFoldConfig } from "~/server/generic/list/repo/list";

import { readProductGroupFacts } from "./product-group-facts";

const leaderGroupSchema = z.object({
  brandId: z.uuid(),
  groupKey: z.uuid(),
});

const memberFactRowSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  facts: productGroupFacts,
});

const FOLD_MAKER_ALIAS = "fold_maker";

/** ECMAScript WhiteSpace + LineTerminator set so SQL matches JS `String.prototype.trim()`. */
const JS_TRIM_CHARS =
  " \t\n\r\v\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

/** Single SQL normalization copy; matches `normalizeGroupFactValue` in `@cubby/schemas/product-group`. */
const normalizedFactSql = (alias: string, key: string): SQL =>
  sql`lower(btrim(coalesce(${sql.identifier(alias)}.facts->${key}->>'value', ''), ${JS_TRIM_CHARS}))`;

const makerAndKeySql = (alias: string): SQL =>
  sql`${sql.identifier(FOLD_MAKER_ALIAS)}.id IS NOT NULL AND ${sql.identifier(alias)}."groupKey" IS NOT NULL`;

export const productGroupFoldConfig: ListFoldConfig = {
  joins: (query, alias) =>
    query
      .leftJoin(
        sql`"ProductCatalogEntry" ${sql.identifier(alias)}`,
        sql`${sql.identifier(alias)}."productId" = ${product.id}`,
      )
      .leftJoin(
        sql`"Vendor" ${sql.identifier(FOLD_MAKER_ALIAS)}`,
        sql`${sql.identifier(FOLD_MAKER_ALIAS)}.id = ${product.brandId} AND ${namesMakerSql(FOLD_MAKER_ALIAS)}`,
      ),
  partitionBrand: (alias) =>
    sql`CASE WHEN ${makerAndKeySql(alias)} THEN ${product.brandId} END`,
  partitionKey: (alias) =>
    sql`CASE WHEN ${makerAndKeySql(alias)} THEN ${sql.identifier(alias)}."groupKey" ELSE ${product.id} END`,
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
      JOIN "Vendor" brand ON brand.id = p."brandId" AND ${namesMakerSql("brand")}
      JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
      WHERE p.shortcode = ${normalizedCode}
        AND ${notDeleted("p")}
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
  memberDiffs: async (
    db: Database | DrizzleTransaction,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, string>> => {
    if (ids.length < 2) return new Map();
    const { rows } = await unwrapDb(db).execute<Record<string, unknown>>(sql`
      SELECT p.id, p.name, p.size, p.color, coalesce(entry.facts, '{}'::jsonb) AS facts
      FROM "ProductCatalogEntry" entry
      JOIN "Product" p ON p.id = entry."productId" AND ${notDeleted("p")}
      WHERE entry."productId" = ANY(${uuidArrayParam(ids)})
    `);
    const parsed = z.array(memberFactRowSchema).parse(rows);
    const byId = new Map(
      parsed.map((row) => [row.id, readProductGroupFacts(row)]),
    );
    const allFacts = ids.map((id) => byId.get(id) ?? {});
    const differing = differingGroupFactKeys(allFacts);
    if (differing.length === 0) return new Map();
    const out = new Map<string, string>();
    for (const id of ids) {
      const label = formatGroupMemberDiff(byId.get(id) ?? {}, differing);
      if (label) out.set(id, label);
    }
    return out;
  },
};
