import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { retailerShortlistInput } from "@cubby/schemas/retailer-capture";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { purchaseAssociatedEmailsSql } from "~/server/domains/email/repo/email-sql";
import { readRetailerShortlist } from "~/server/domains/work/repo/retailer-shortlist";

import { reportRow, reportRows } from "./query";
const shape = sourcesOverviewData.shape;
const recovery = shape.orderRecoveryInbox.element.shape;
export function readConvergence(db: Database) {
  return reportRow(
    db,
    shape.purchaseConvergence,
    sql`WITH flags AS MATERIALIZED (
 SELECT p.shortcode,p.date,v.name AS "vendorName",EXISTS(${purchaseAssociatedEmailsSql(sql`p.id`)}) AS "hasEmail",
 EXISTS(SELECT FROM "ShopOrder" s WHERE s."linkedPurchaseId"=p.id AND ${notDeleted("s")} AND s.source<>${shopOrderSource.enum.shipment}) AS "hasShop",
 EXISTS(SELECT FROM "ShopOrder" s WHERE s."linkedPurchaseId"=p.id AND ${notDeleted("s")} AND s.source=${shopOrderSource.enum.shopify}) AS "shopOriginIndependent",
 EXISTS(SELECT FROM "FinancialTransactionAllocation" a JOIN "FinancialTransaction" t ON t.id=a."transactionId" AND ${notDeleted("t")} WHERE a."purchaseId"=p.id AND ${notDeleted("a")}) AS "hasBank",
 EXISTS(SELECT FROM "Shipment" s WHERE s."purchaseId"=p.id AND ${notDeleted("s")}) AS "hasShipment",
 EXISTS(SELECT FROM "Expense" e WHERE e."purchaseId"=p.id AND ${notDeleted("e")} AND e."lineKind"=${expenseLineKindSchema.enum.shipping}) AS freight
 FROM "Purchase" p LEFT JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")} WHERE ${notDeleted("p")}
 ), scored AS (SELECT *, ("hasEmail" OR ("hasShop" AND NOT "shopOriginIndependent"))::int+"shopOriginIndependent"::int+"hasBank"::int AS sources,
 ("hasShipment" OR freight OR "shopOriginIndependent") AS "shippingExpected" FROM flags)
 SELECT count(*)::int AS total,count(*) FILTER(WHERE sources=3)::int AS "threeWayMatched",count(*) FILTER(WHERE sources=2)::int AS "twoWayMatched",
 count(*) FILTER(WHERE sources=1)::int AS "singleSource",count(*) FILTER(WHERE NOT "shippingExpected")::int AS "shippingNotExpected",
 count(*) FILTER(WHERE sources=0 OR ("shippingExpected" AND NOT "hasShipment"))::int AS "missingEvidence",
 coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.date DESC NULLS LAST,r.shortcode) FROM (SELECT * FROM scored ORDER BY date DESC NULLS LAST,shortcode LIMIT 30) r),'[]'::jsonb) AS recent FROM scored`,
  );
}
export async function readRecovery(db: Database) {
  const [gaps, shortlist] = await Promise.all([
    reportRows(
      db,
      shape.orderRecoveryInbox.element,
      sql`WITH charges AS (
 SELECT coalesce(nullif(btrim(t.merchant),''),${"Unknown merchant"}) AS merchant, t."amountMinor" AS amount FROM "FinancialTransaction" t
 WHERE ${notDeleted("t")} AND t.kind=${financialTransactionKind.enum.purchase} AND t.status NOT IN (${financialTransactionStatus.enum.void},${financialTransactionStatus.enum.expected})
 AND NOT EXISTS(SELECT FROM "FinancialTransactionAllocation" a WHERE a."transactionId"=t.id AND ${notDeleted("a")}))
 SELECT ${recovery.kind.enum.unallocated_charge}::text AS kind,coalesce(v.name,c.merchant) AS "vendorName",v.shortcode AS "vendorShortcode",count(*)::int AS "orderCount",sum(abs(c.amount))::float8 AS "totalCents",
 ${recovery.effort.enum.medium}::text AS effort,${"Review charges"}::text AS "actionLabel",${"/financial-transactions"}::text AS "targetLink" FROM charges c
 LEFT JOIN LATERAL (SELECT min(name) AS name,min(shortcode) AS shortcode FROM "Vendor" WHERE ${notDeleted("Vendor")} AND lower(name)=lower(c.merchant) HAVING count(*)=1) v ON true WHERE c.merchant IS NOT NULL GROUP BY 2,3
 UNION ALL SELECT ${recovery.kind.enum.shop_email_lead},coalesce(v.name,s."sellerName",${"Unknown seller"}),v.shortcode,count(*)::int,coalesce(sum(abs(s."totalMinor")) FILTER (WHERE upper(s.currency)=${"USD"}),0)::float8,${recovery.effort.enum.low},${"Review Shop orders"},${"/shop-orders"}
 FROM "ShopOrder" s LEFT JOIN "Vendor" v ON v.id=s."vendorId" AND ${notDeleted("v")} WHERE ${notDeleted("s")} AND s.source=${shopOrderSource.enum.email} AND s."linkedPurchaseId" IS NULL GROUP BY 2,3`,
    ),
    readRetailerShortlist(
      db,
      retailerShortlistInput.parse({ limit: 50, ordersPerRetailer: 1 }),
    ),
  ]);
  return [
    ...gaps,
    ...shortlist.retailers.map((r) => ({
      kind: "retailer_shortlist" as const,
      vendorName: r.vendorName,
      vendorShortcode: r.vendorId,
      orderCount: r.openPurchaseCount,
      totalCents: Math.round(100 * r.openTotalAmount),
      effort: "high" as const,
      actionLabel: "Review retailer",
      targetLink: "/vendors/" + r.vendorId,
    })),
  ]
    .sort(
      (a, b) =>
        b.totalCents - a.totalCents ||
        b.orderCount - a.orderCount ||
        a.vendorName.localeCompare(b.vendorName),
    )
    .slice(0, 100);
}
