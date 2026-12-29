import {
  productId,
  productShortcode,
  type ProductId,
} from "@cubby/schemas/identifiers";
import {
  productPurchased,
  type ProductPurchased,
} from "@cubby/schemas/product-purchased";
import { sql, type SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";

import { projectionRows } from "./kit-projection";
import { PRICING_OWN_PREDICATES } from "./pricing";

function purchasedQuery(productScope: SQL, vendorScope = sql``) {
  const date = sql`coalesce(po.date, kpe.date)`;
  const packCount = expensePackCount("kpe");
  const quantity = sql`abs(${packCount})`;
  return sql`
    SELECT p.id AS "productId", p.shortcode AS "productShortcode",
           coalesce(sum(${quantity}), 0)::float8 AS "knownUnitCount",
           count(DISTINCT po.id)::int AS "orderCount",
           count(*) FILTER (WHERE ${packCount} IS NULL)::int AS "unknownQuantityCount",
           jsonb_agg(jsonb_build_object(
             'expenseId', kpe.shortcode,
             'expenseName', kpe.name,
             'purchase', CASE WHEN po.id IS NOT NULL THEN jsonb_build_object(
               'id', po.shortcode,
               'name', coalesce(nullif(po."displayLabel", ''), nullif(po."orderId", ''))
             ) END,
             'date', ${date}::text,
             'quantity', ${quantity}
           ) ORDER BY ${date} DESC NULLS LAST, kpe.id DESC) AS lines
      FROM "Product" p
      JOIN "Expense" kpe ON kpe."productId" = p.id
      LEFT JOIN "Purchase" po ON po.id = kpe."purchaseId" AND ${notDeleted("po")}
      ${vendorScope}
     WHERE ${productScope} AND ${notDeleted("p")} AND ${sql.raw(PRICING_OWN_PREDICATES)}
     GROUP BY p.id
  `;
}

/** Paid acquisition history booked directly against each product. */
export async function loadProductPurchased(
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, ProductPurchased>> {
  if (ids.length === 0) return new Map();
  const rows = projectionRows(
    await unwrapDb(db).execute(
      purchasedQuery(sql`p.id = ANY(${uuidArrayParam(ids)})`),
    ),
    productPurchased.extend({ productId }),
  );
  return new Map(
    rows.map(({ productId: id, ...purchased }) => [id, purchased]),
  );
}

/** A vendor gets only the lines attached to its own live orders. */
export async function loadVendorProductPurchased(
  db: Database,
  vendorShortcode: string,
  productShortcodes: readonly string[],
): Promise<Map<string, ProductPurchased>> {
  if (productShortcodes.length === 0) return new Map();
  const rows = projectionRows(
    await unwrapDb(db).execute(
      purchasedQuery(
        sql`p.shortcode = ANY(${textArrayParam(productShortcodes)})`,
        sql`JOIN "Vendor" v ON v.id = po."vendorId" AND v.shortcode = ${vendorShortcode} AND ${notDeleted("v")}`,
      ),
    ),
    productPurchased.extend({ productShortcode }),
  );
  return new Map(
    rows.map(({ productShortcode: code, ...purchased }) => [code, purchased]),
  );
}
