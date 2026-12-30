import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { retailerShortlistInput } from "@cubby/schemas/retailer-capture";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sql } from "drizzle-orm";

import {
  computePurchaseReadSnapshotRowsSql,
  dirtyPurchaseSnapshotIdsSql,
} from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { readRetailerShortlist } from "~/domains/work/server/repo/retailer-shortlist";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";

import { reportRow, reportRows } from "./query";
const shape = sourcesOverviewData.shape;
const recovery = shape.orderRecoveryInbox.element.shape;
export function readConvergence(db: Database) {
  return reportRow(
    db,
    shape.purchaseConvergence,
    sql`WITH dirty_ids AS MATERIALIZED (
  ${dirtyPurchaseSnapshotIdsSql()}
 ), snap_rows AS (
  SELECT
   prs."purchaseId",
   prs."hasEmail",
   prs."hasShop",
   prs."shopOriginIndependent",
   prs."hasBank",
   prs."hasShipment",
   prs."hasFreight" AS freight
  FROM "PurchaseReadSnapshot" prs
  WHERE prs."purchaseId" NOT IN (SELECT id FROM dirty_ids)
  UNION ALL
  SELECT
   live."purchaseId",
   live."hasEmail",
   live."hasShop",
   live."shopOriginIndependent",
   live."hasBank",
   live."hasShipment",
   live."hasFreight" AS freight
  FROM (${computePurchaseReadSnapshotRowsSql(sql`SELECT id FROM dirty_ids`)}) live
  WHERE EXISTS (SELECT 1 FROM dirty_ids)
 ), flags AS MATERIALIZED (
  SELECT p.shortcode, p.date, v.name AS "vendorName",
   coalesce(s."hasEmail", false) AS "hasEmail",
   coalesce(s."hasShop", false) AS "hasShop",
   coalesce(s."shopOriginIndependent", false) AS "shopOriginIndependent",
   coalesce(s."hasBank", false) AS "hasBank",
   coalesce(s."hasShipment", false) AS "hasShipment",
   coalesce(s.freight, false) AS freight
  FROM "Purchase" p
  JOIN snap_rows s ON s."purchaseId" = p.id
  LEFT JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
  WHERE ${notDeleted("p")}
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
 AND NOT EXISTS(SELECT FROM "FinancialTransactionAllocation" a WHERE a."transactionId"=t.id AND ${notDeleted("a")})
 AND NOT EXISTS(SELECT FROM "Expense" e WHERE e."bookingTransactionCode"=t.shortcode AND ${notDeleted("e")}))
 SELECT ${recovery.kind.enum.unallocated_charge}::text AS kind,coalesce(v.name,c.merchant) AS "vendorName",v.shortcode AS "vendorShortcode",count(*)::int AS "orderCount",sum(abs(c.amount))::float8 AS "totalCents",
 ${recovery.effort.enum.medium}::text AS effort,${"Review charges"}::text AS "actionLabel",${"/financial-transactions?filters=none"}::text AS "targetLink" FROM charges c
 LEFT JOIN LATERAL (SELECT min(name) AS name,min(shortcode) AS shortcode FROM "Vendor" WHERE ${notDeleted("Vendor")} AND lower(name)=lower(c.merchant) HAVING count(*)=1) v ON true GROUP BY 2,3
 UNION ALL SELECT ${recovery.kind.enum.shop_email_lead},coalesce(v.name,s."sellerName",${"Unknown seller"}),v.shortcode,count(*)::int,coalesce(sum(abs(s."totalMinor")) FILTER (WHERE upper(s.currency)=${"USD"}),0)::float8,${recovery.effort.enum.low},${"Review Shop orders"},${"/shop-orders?filters=none"}
 FROM "ShopOrder" s LEFT JOIN "Vendor" v ON v.id=s."vendorId" AND ${notDeleted("v")} WHERE ${notDeleted("s")} AND s.source=${shopOrderSource.enum.email} AND s."linkedPurchaseId" IS NULL GROUP BY 2,3`,
    ),
    readRetailerShortlist(
      db,
      retailerShortlistInput.parse({
        lane: "laptop",
        limit: 50,
        ordersPerRetailer: 1,
      }),
    ),
  ]);
  return [
    ...gaps,
    ...shortlist.retailers.map((r) => ({
      kind: "retailer_shortlist" as const,
      vendorName: `${r.vendorName} · ${r.account?.memberName ?? "Account unconfirmed"}`,
      vendorShortcode: r.vendorId,
      orderCount: r.openPurchaseCount,
      totalCents: Math.round(100 * r.openTotalAmount),
      effort: "high" as const,
      actionLabel: "Review session",
      targetLink: "/work?tab=laptop",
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
