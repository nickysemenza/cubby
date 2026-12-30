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
import { groupBy, uniq } from "es-toolkit";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";

import { PRICING_OWN_PREDICATES } from "./acquisition-lines";
import {
  kitAncestorCteSql,
  kitSeedForProductIds,
  projectionRows,
} from "./kit-projection";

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

const containingKit = z.object({
  target: productId,
  kitId: productId,
  kitCode: productShortcode,
  kitName: z.string(),
  /** Units of the target that one of this kit holds, across nested kits. */
  unitsPerKit: z.number(),
});

/** Every live kit that contains each product, directly or inside another kit. */
const containingKitsQuery = (ids: readonly ProductId[]) => sql`
  ${kitAncestorCteSql(kitSeedForProductIds(ids))}
  SELECT ka.target, k.id AS "kitId", k.shortcode AS "kitCode",
         k.name AS "kitName", sum(ka."unitWeight")::float8 AS "unitsPerKit"
    FROM kit_anc ka
    JOIN "Product" k ON k.id = ka."productId"
   WHERE ka.depth > 0 AND k.id <> ka.target
   GROUP BY ka.target, k.id
   ORDER BY k.name, k.id`;

/** Whether the Product `id` arrived inside a kit that was paid for. */
export const cameInPurchasedKitSql = (id: SQL) => sql`EXISTS (
  ${kitAncestorCteSql(sql`SELECT ${id}, ${id}, 1::numeric, 1::numeric, 0`)}
  SELECT FROM kit_anc ka JOIN "Expense" kpe ON kpe."productId" = ka."productId"
   WHERE ka.depth > 0 AND ${notDeleted("kpe")} AND ${sql.raw(PRICING_OWN_PREDICATES)}
)`;

const NOTHING_PAID: ProductPurchased = {
  knownUnitCount: 0,
  orderCount: 0,
  unknownQuantityCount: 0,
  lines: [],
};

/**
 * Paid acquisition history of each product: its own lines, and apart from them
 * the lines of any kit it came in. A kit's cost stays on the kit.
 */
export async function loadProductPurchased(
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, ProductPurchased>> {
  if (ids.length === 0) return new Map();
  const kits = projectionRows(
    await unwrapDb(db).execute(containingKitsQuery(ids)),
    containingKit,
  );
  const buyable = uniq([...ids, ...kits.map(({ kitId }) => kitId)]);
  const rows = projectionRows(
    await unwrapDb(db).execute(
      purchasedQuery(sql`p.id = ANY(${uuidArrayParam(buyable)})`),
    ),
    productPurchased.extend({ productId }),
  );
  const paid = new Map(
    rows.map(({ productId: id, ...purchased }) => [id, purchased]),
  );
  const kitsByTarget = groupBy(kits, ({ target }) => target);
  const purchasedById = new Map<ProductId, ProductPurchased>();
  for (const id of ids) {
    const own = paid.get(id);
    const viaKits = (kitsByTarget[id] ?? []).flatMap((kit) => {
      const bought = paid.get(kit.kitId);
      if (!bought) return [];
      return [
        {
          ...bought,
          kit: { id: kit.kitCode, name: kit.kitName },
          knownUnitCount: bought.knownUnitCount * kit.unitsPerKit,
          lines: bought.lines.map((line) => ({
            ...line,
            quantity:
              line.quantity === null ? null : line.quantity * kit.unitsPerKit,
          })),
        },
      ];
    });
    if (own || viaKits.length > 0)
      purchasedById.set(id, {
        ...(own ?? NOTHING_PAID),
        ...(viaKits.length > 0 && { viaKits }),
      });
  }
  return purchasedById;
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
