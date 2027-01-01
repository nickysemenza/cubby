import type { ReportBlock, ReportTime } from "@cubby/schemas/entity-report";
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, desc, eq, sql } from "drizzle-orm";

import { unitPriceText } from "~/domains/price/server/repo/price";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { price, product, vendor } from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { rankedPurchaseRecords } from "~/server/lib/ranked-purchase-records";

export async function ingredientSellersSummary(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const id = await resolveOrThrow(db, "ingredient", code);
  return rankedPurchaseRecords(
    db,
    "v",
    sql`
    FROM "Product" product
    JOIN "Expense" e ON e."productId" = product.id AND ${notDeleted("e")}
    JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
    JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
    WHERE product."ingredientId" = ${id} AND ${notDeleted("product")}
    `,
    {
      entity: "vendor",
      dateLine: (latest) =>
        latest ? "Last purchase" : "Purchase date not recorded",
      connection: {
        source: { entityKind: "ingredient", entityId: code },
        viewKey: "vendors",
      },
      empty: "No purchases of its products yet.",
    },
  );
}

/** What each seller asks for this ingredient's products, newest first. */
export async function ingredientPricesReport(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const id = await resolveOrThrow(db, "ingredient", code);
  const rows = await getDb(db)
    .select({
      id: price.shortcode,
      product: product.name,
      seller: vendor.name,
      price: price.price,
      amountValue: price.amountValue,
      amountUnit: price.amountUnit,
      seenOn: price.seenOn,
      estimated: price.estimated,
      total: sql<number>`count(*) OVER ()::int`,
    })
    .from(price)
    .innerJoin(
      product,
      and(eq(product.id, price.productId), notDeleted(product)),
    )
    .leftJoin(vendor, and(eq(vendor.id, price.vendorId), notDeleted(vendor)))
    .where(and(eq(product.ingredientId, id), notDeleted(price)))
    .orderBy(desc(price.seenOn), price.id)
    .limit(20);
  if (rows.length === 0) return [];
  return [
    {
      kind: "records",
      rows: rows.map((row) => ({
        entity: "price",
        id: row.id,
        title: row.product,
        trailing: unitPriceText(minorToMoney(row.price), row),
        time: { kind: "date", value: row.seenOn } satisfies ReportTime,
        lines: [
          { text: row.estimated ? "Estimate" : (row.seller ?? "No seller") },
        ],
      })),
      totalCount: rows[0]?.total ?? 0,
      empty: "No prices recorded.",
    },
  ];
}
