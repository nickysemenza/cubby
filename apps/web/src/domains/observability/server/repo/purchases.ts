import { BACKGROUND_ACCOUNT_LIMIT_MAX } from "@cubby/schemas/background-overview";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import {
  type LedgerPartyShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { retailerShortlistInput } from "@cubby/schemas/retailer-capture";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  financialTransactionAccountOwnerSql,
  unmatchedPurchaseChargeSql,
} from "~/domains/financial-transaction/server/repo/unmatched-purchase-charge-sql";
import { effectivePurchaseOwnerSql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import {
  computePurchaseReadSnapshotRowsSql,
  dirtyPurchaseSnapshotIdsSql,
} from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { readRetailerShortlist } from "~/domains/work/server/repo/retailer-shortlist";
import { trimTextSql } from "~/server/db/computed/text-whitespace";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ledgerParty, vendorAccount } from "~/server/db/retained-tables";

import { reportRow, reportRows } from "./query";
const shape = sourcesOverviewData.shape;
const recovery = shape.orderRecoveryInbox.element.shape;
const RECENT_PURCHASES_PER_MEMBER = 30;

export function readConvergence(db: Database) {
  const effectiveOwner = effectivePurchaseOwnerSql({
    purchaserOverrideId: sql`p."purchaserOverrideId"`,
    accountPartyId: sql`va."ledgerPartyId"`,
  });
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
   owner_lp.shortcode AS "ownerShortcode",
   coalesce(s."hasEmail", false) AS "hasEmail",
   coalesce(s."hasShop", false) AS "hasShop",
   coalesce(s."shopOriginIndependent", false) AS "shopOriginIndependent",
   coalesce(s."hasBank", false) AS "hasBank",
   coalesce(s."hasShipment", false) AS "hasShipment",
   coalesce(s.freight, false) AS freight
  FROM "Purchase" p
  JOIN snap_rows s ON s."purchaseId" = p.id
  LEFT JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
  LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
  LEFT JOIN "LedgerParty" owner_lp
   ON owner_lp.id = ${effectiveOwner}
   AND ${notDeleted("owner_lp")}
   AND owner_lp.kind = ${ledgerPartyKind.enum.member}
  WHERE ${notDeleted("p")}
 ), scored AS (
  SELECT *,
   ("hasEmail" OR ("hasShop" AND NOT "shopOriginIndependent"))::int+"shopOriginIndependent"::int+"hasBank"::int AS sources,
   ("hasShipment" OR freight OR "shopOriginIndependent") AS "shippingExpected"
  FROM flags
 ), ranked_recent AS (
  SELECT
   shortcode,
   date,
   "vendorName",
   "hasEmail",
   "hasShop",
   "shopOriginIndependent",
   "hasBank",
   "hasShipment",
   "shippingExpected",
   CASE
    WHEN "ownerShortcode" IS NOT NULL THEN jsonb_build_array("ownerShortcode")
    ELSE '[]'::jsonb
   END AS "ledgerPartyIds",
   row_number() OVER (
    PARTITION BY "ownerShortcode"
    ORDER BY date DESC NULLS LAST, shortcode
   ) AS rn
  FROM scored
 )
 SELECT count(*)::int AS total,count(*) FILTER(WHERE sources=3)::int AS "threeWayMatched",count(*) FILTER(WHERE sources=2)::int AS "twoWayMatched",
 count(*) FILTER(WHERE sources=1)::int AS "singleSource",count(*) FILTER(WHERE NOT "shippingExpected")::int AS "shippingNotExpected",
 count(*) FILTER(WHERE sources=0 OR ("shippingExpected" AND NOT "hasShipment"))::int AS "missingEvidence",
 coalesce((
  SELECT jsonb_agg(
   jsonb_build_object(
    'shortcode', r.shortcode,
    'vendorName', r."vendorName",
    'hasEmail', r."hasEmail",
    'hasShop', r."hasShop",
    'shopOriginIndependent', r."shopOriginIndependent",
    'hasBank', r."hasBank",
    'hasShipment', r."hasShipment",
    'shippingExpected', r."shippingExpected",
    'ledgerPartyIds', r."ledgerPartyIds"
   )
   ORDER BY r.date DESC NULLS LAST, r.shortcode
  )
  FROM ranked_recent r
  WHERE r.rn <= ${RECENT_PURCHASES_PER_MEMBER}
 ),'[]'::jsonb) AS recent FROM scored`,
  );
}
export type PaymentMatchStats = {
  totalPurchaseCharges: number;
  matchedPurchaseCharges: number;
  unmatchedPurchaseCharges: number;
};

type UnmatchedMerchantRow = {
  merchant: string | null;
  vendorShortcode: string | null;
  vendorName: string | null;
  memberShortcode: string | null;
  charges: number;
  totalCents: number;
};

export type PaymentMatchSummary = {
  stats: PaymentMatchStats;
  merchants: UnmatchedMerchantRow[];
  merchantsTotal: number;
};

/** Viewer-independent purchase charge match totals using `unmatchedPurchaseChargeSql`. */
export async function readPaymentMatchStats(
  db: Database,
): Promise<PaymentMatchStats> {
  const { rows } = await repositoryQueries(db).execute<{
    total: number;
    unmatched: number;
  }>(sql`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE ${unmatchedPurchaseChargeSql("t")})::int AS unmatched
    FROM "FinancialTransaction" t
    WHERE ${notDeleted("t")}
      AND t.kind = ${financialTransactionKind.enum.purchase}
      AND t.status NOT IN (${financialTransactionStatus.enum.void}, ${financialTransactionStatus.enum.expected})`);
  const total = rows[0]?.total ?? 0;
  const unmatched = rows[0]?.unmatched ?? 0;
  return {
    totalPurchaseCharges: total,
    matchedPurchaseCharges: Math.max(0, total - unmatched),
    unmatchedPurchaseCharges: unmatched,
  };
}

/** SQL builder for {@link readPaymentMatchSummary} (exported for EXPLAIN verification). */
export function buildPaymentMatchSummarySql(
  merchantLimit: number = BACKGROUND_ACCOUNT_LIMIT_MAX,
) {
  return sql`
    WITH base AS MATERIALIZED (
      SELECT
        t.id,
        nullif(${trimTextSql(sql`t.merchant`)}, '') AS merchant,
        mv.id AS "liveMerchantVendorId",
        abs(t."amountMinor") AS amount,
        ${unmatchedPurchaseChargeSql("t")} AS is_unmatched,
        ${financialTransactionAccountOwnerSql("t")} AS "ownerShortcode"
      FROM "FinancialTransaction" t
      LEFT JOIN "Vendor" mv ON mv.id = t."merchantVendorId" AND ${notDeleted("mv")}
      WHERE ${notDeleted("t")}
        AND t.kind = ${financialTransactionKind.enum.purchase}
        AND t.status NOT IN (${financialTransactionStatus.enum.void}, ${financialTransactionStatus.enum.expected})
    ),
    totals AS (
      SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE is_unmatched)::int AS unmatched
      FROM base
    ),
    grouped_raw AS (
      SELECT
        b.merchant,
        b."ownerShortcode" AS "memberShortcode",
        CASE
          WHEN count(DISTINCT b."liveMerchantVendorId") = 1
          THEN (array_agg(b."liveMerchantVendorId") FILTER (WHERE b."liveMerchantVendorId" IS NOT NULL))[1]
          ELSE NULL
        END AS "storedVendorId",
        count(*)::int AS charges,
        round(coalesce(sum(b.amount), 0))::bigint AS "totalCents"
      FROM base b
      WHERE b.is_unmatched
      GROUP BY b.merchant, b."ownerShortcode"
    ),
    grouped AS (
      SELECT
        g.merchant,
        g."memberShortcode",
        coalesce(sv.shortcode, nv.shortcode) AS "vendorShortcode",
        coalesce(sv.name, nv.name) AS "vendorName",
        g.charges,
        g."totalCents"
      FROM grouped_raw g
      LEFT JOIN "Vendor" sv ON sv.id = g."storedVendorId" AND ${notDeleted("sv")}
      LEFT JOIN LATERAL (
        SELECT min(vn.name) AS name, min(vn.shortcode) AS shortcode
        FROM "Vendor" vn
        WHERE g."storedVendorId" IS NULL
          AND g.merchant IS NOT NULL
          AND ${notDeleted("vn")}
          AND lower(vn.name) = lower(g.merchant)
        HAVING count(*) = 1
      ) nv ON true
    ),
    ordered AS (
      SELECT *,
        row_number() OVER (
          ORDER BY "totalCents" DESC, charges DESC, coalesce("vendorName", merchant, ${"Unknown merchant"}) ASC, merchant ASC NULLS LAST, "memberShortcode" ASC NULLS LAST
        ) AS rn,
        count(*) OVER ()::int AS "merchantsTotal"
      FROM grouped
    )
    SELECT
      totals.total,
      totals.unmatched,
      coalesce((SELECT max("merchantsTotal") FROM ordered), 0)::int AS "merchantsTotal",
      coalesce((
        SELECT jsonb_agg(
          jsonb_build_object(
            'merchant', o.merchant,
            'vendorShortcode', o."vendorShortcode",
            'vendorName', o."vendorName",
            'memberShortcode', o."memberShortcode",
            'charges', o.charges,
            'totalCents', o."totalCents"::float8
          )
          ORDER BY o.rn
        )
        FROM ordered o
        WHERE o.rn <= ${merchantLimit}
      ), '[]'::jsonb) AS merchants
    FROM totals`;
}

/**
 * Single-pass payment match totals + full unmatched merchant breakdown grouped
 * by `(trimmed raw bank merchant, account owner)` for the Background work
 * `match_payments` goal, capped at `merchantLimit`. Uses the shared
 * `unmatchedPurchaseChargeSql` and `financialTransactionAccountOwnerSql` rules
 * so row links filter the exact same population.
 */
export async function readPaymentMatchSummary(
  db: Database,
  merchantLimit: number = BACKGROUND_ACCOUNT_LIMIT_MAX,
): Promise<PaymentMatchSummary> {
  const { rows } = await repositoryQueries(db).execute<{
    total: number;
    unmatched: number;
    merchantsTotal: number;
    merchants: UnmatchedMerchantRow[];
  }>(buildPaymentMatchSummarySql(merchantLimit));
  const row = rows[0];
  const total = row?.total ?? 0;
  const unmatched = row?.unmatched ?? 0;
  return {
    stats: {
      totalPurchaseCharges: total,
      matchedPurchaseCharges: Math.max(0, total - unmatched),
      unmatchedPurchaseCharges: unmatched,
    },
    merchants: (row?.merchants ?? []).map((m) => ({
      ...m,
      totalCents: Math.max(0, Math.round(Number(m.totalCents))),
    })),
    merchantsTotal: row?.merchantsTotal ?? 0,
  };
}

/** One row per Vendor and owner, so no count mixes two members' orders. */
export async function readRecovery(db: Database) {
  const gaps = await reportRows(
    db,
    shape.orderRecoveryInbox.element,
    sql`WITH charges AS (
 SELECT coalesce(nullif(${trimTextSql(sql`t.merchant`)}, ''), ${"Unknown merchant"}) AS merchant,
  t."amountMinor" AS amount,
  ${financialTransactionAccountOwnerSql("t")} AS "ownerShortcode"
 FROM "FinancialTransaction" t
 WHERE ${unmatchedPurchaseChargeSql("t")})
 SELECT ${recovery.kind.enum.unallocated_charge}::text AS kind,
  coalesce(v.name,c.merchant) AS "vendorName",
  v.shortcode AS "vendorShortcode",
  count(*)::int AS "orderCount",
  sum(abs(c.amount))::float8 AS "totalCents",
  ${recovery.effort.enum.medium}::text AS effort,
  ${"Review charges"}::text AS "actionLabel",
  ${"/financial-transactions?filters=none"}::text AS "targetLink",
  array_remove(ARRAY[c."ownerShortcode"], NULL) AS "ledgerPartyIds"
 FROM charges c
 LEFT JOIN LATERAL (SELECT min(name) AS name,min(shortcode) AS shortcode FROM "Vendor" WHERE ${notDeleted("Vendor")} AND lower(name)=lower(c.merchant) HAVING count(*)=1) v ON true GROUP BY 2,3,c."ownerShortcode"
 UNION ALL
 SELECT ${recovery.kind.enum.shop_email_lead},
  coalesce(v.name,s."sellerName",${"Unknown seller"}),
  v.shortcode,
  count(*)::int,
  coalesce(sum(abs(s."totalMinor")) FILTER (WHERE upper(s.currency)=${"USD"}),0)::float8,
  ${recovery.effort.enum.low},
  ${"Review Shop orders"},
  ${"/shop-orders?filters=none"},
  array_remove(ARRAY[lp.shortcode], NULL)
 FROM "ShopOrder" s
 LEFT JOIN "Vendor" v ON v.id=s."vendorId" AND ${notDeleted("v")}
 LEFT JOIN "LedgerParty" lp ON lp.id=s."ledgerPartyId" AND ${notDeleted("lp")} AND lp.kind = ${ledgerPartyKind.enum.member}
 WHERE ${notDeleted("s")} AND s.source=${shopOrderSource.enum.email} AND s."linkedPurchaseId" IS NULL GROUP BY 2,3,lp.shortcode`,
  );
  const shortlist = await readRetailerShortlist(
    db,
    retailerShortlistInput.parse({
      lane: "laptop",
      limit: 50,
      ordersPerRetailer: 1,
    }),
  );
  const accountCodes = [
    ...new Set(
      shortlist.retailers.flatMap((r) => (r.account ? [r.account.id] : [])),
    ),
  ];
  const accountOwnerByShortcode = new Map<string, LedgerPartyShortcode>();
  if (accountCodes.length > 0) {
    const accountRows = await repositoryQueries(db)
      .select({
        accountShortcode: vendorAccount.shortcode,
        ownerShortcode: ledgerParty.shortcode,
      })
      .from(vendorAccount)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, vendorAccount.ledgerPartyId),
          notDeleted(ledgerParty),
          eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        ),
      )
      .where(
        and(
          inArray(vendorAccount.shortcode, accountCodes),
          notDeleted(vendorAccount),
        ),
      );
    for (const row of accountRows) {
      accountOwnerByShortcode.set(
        row.accountShortcode,
        parseShortcodeFor("ledgerParty", row.ownerShortcode),
      );
    }
  }
  return [
    ...gaps,
    ...shortlist.retailers.map((r) => {
      const owner = r.account
        ? accountOwnerByShortcode.get(r.account.id)
        : undefined;
      return {
        kind: "retailer_shortlist" as const,
        vendorName: `${r.vendorName} · ${r.account?.memberName ?? "Account unconfirmed"}`,
        vendorShortcode: r.vendorId,
        orderCount: r.openPurchaseCount,
        totalCents: Math.round(100 * r.openTotalAmount),
        effort: "high" as const,
        actionLabel: "Review session",
        targetLink: "/work?tab=laptop",
        ledgerPartyIds: owner ? [owner] : [],
      };
    }),
  ]
    .sort(
      (a, b) =>
        b.totalCents - a.totalCents ||
        b.orderCount - a.orderCount ||
        a.vendorName.localeCompare(b.vendorName),
    )
    .slice(0, 100);
}
