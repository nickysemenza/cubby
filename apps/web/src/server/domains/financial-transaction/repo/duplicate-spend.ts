import { type SQL, sql } from "drizzle-orm";

import { minorToDollarsSql } from "~/server/db/computed/money";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
import {
  expense,
  product,
  purchase,
  vendor,
} from "~/server/db/retained-tables";
import { financialTransactionAllocation } from "~/server/db/tables/finance";

const DUPLICATE_SPEND_NAME_SIMILARITY = 0.15;
export const DUPLICATE_SPEND_DAY_WINDOW = 7;
const DUPLICATE_PURCHASE_SIMILAR_VENDOR_DAYS = 4;
const DUPLICATE_PURCHASE_CROSS_VENDOR_LUMP_DAYS = 2;
const DUPLICATE_PURCHASE_VENDOR_SIMILARITY = 0.4;
const DUPLICATE_PURCHASE_LUMP_MIN_MINOR = 1000;
const DUPLICATE_PURCHASE_ROUND_LUMP_MIN_MINOR = 5000;
const DUPLICATE_PURCHASE_MAX_PEERS_PER_SCOPE = 5;

export type DuplicatePurchaseMatchKind =
  | "same_order_id"
  | "same_vendor"
  | "similar_vendor"
  | "cross_vendor_lump";

export type DuplicatePurchaseRow = {
  purchaseEntityId: string;
  purchaseId: string;
  peerPurchaseEntityId: string;
  peerPurchaseId: string;
  vendorName: string | null;
  peerVendorName: string | null;
  amount: number;
  purchaseDate: string | null;
  peerDate: string | null;
  dayDelta: number;
  matchKind: DuplicatePurchaseMatchKind;
};

export type DuplicateSpendRow = {
  id: string;
  expenseId: string;
  purchaseEntityId: string;
  expenseName: string;
  cost: number;
  expenseDate: string | null;
  purchaseId: string;
  vendorName: string | null;
  vendorId: string | null;
  purchaseDate: string | null;
  purchaseExpenseTotal: number;
  purchaseStatedTotal: number | null;
  purchaseExpenseCount: number;
  dayDelta: number;
  nameSimilarity: number;
  alternateMatchCount: number;
};

/** Candidate pairs require matching money and dates before comparing names. */
export const duplicateSpendCandidatesSql = (expenseIds?: readonly string[]) => {
  const cents = (value: SQL) => sql`round(${value}::numeric, 2)`;
  const expenseTotal = sql`(COALESCE(sum(le."costMinor"), 0) / 100.0)`;
  const statedTotal = minorToDollarsSql(sql`p."statedTotalMinor"`, "numeric");

  return sql`
    WITH orphan AS (
      SELECT e.id, e."shortcode", e."name", (e."costMinor" / 100.0) AS "cost", e."date"
      FROM ${expense} e
      WHERE ${notDeleted("e")}
        ${expenseIds ? sql`AND e.id = ANY(${columnArrayParam(expenseIds)}::uuid[])` : sql``}
        AND e."purchaseId" IS NULL
        AND ${sql.raw(actualExpenseSql("e"))}
        AND e."costMinor" IS NOT NULL
        AND e."costMinor" <> 0
    ),
    purchase_total AS (
      SELECT
        p."id",
        p."shortcode",
        p."date",
        (${statedTotal}) AS "statedTotal",
        v."name" AS "vendorName",
        v."shortcode" AS "vendorId",
        ${expenseTotal}::double precision AS "expenseTotal",
        count(le."id")::int AS "expenseCount"
      FROM ${purchase} p
      LEFT JOIN ${vendor} v
        ON v."id" = p."vendorId" AND ${notDeleted("v")}
      LEFT JOIN ${expense} le
        ON le."purchaseId" = p."id" AND ${notDeleted("le")}
      WHERE ${notDeleted("p")}
        AND EXISTS (
          SELECT 1 FROM orphan o
          WHERE p.date BETWEEN o.date - ${DUPLICATE_SPEND_DAY_WINDOW}::integer
                           AND o.date + ${DUPLICATE_SPEND_DAY_WINDOW}::integer
        )
      GROUP BY
        p."id", p."shortcode", p."date", (${statedTotal}), v."name", v."shortcode"
    ),
    pair AS (
      SELECT
        o."shortcode" AS "id",
        o.id AS "expenseId",
        t.id AS "purchaseEntityId",
        o."name" AS "expenseName",
        o."cost"::double precision AS "cost",
        o."date"::text AS "expenseDate",
        t."shortcode" AS "purchaseId",
        t."vendorName",
        t."vendorId",
        t."date"::text AS "purchaseDate",
        t."expenseTotal" AS "purchaseExpenseTotal",
        t."statedTotal"::double precision AS "purchaseStatedTotal",
        t."expenseCount" AS "purchaseExpenseCount",
        abs(o."date" - t."date")::int AS "dayDelta",
        max(greatest(
          word_similarity(o."name", le."name"),
          word_similarity(o."name", COALESCE(pd."name", ''))
        ))::double precision AS "nameSimilarity"
      FROM orphan o
      JOIN purchase_total t
        ON abs(o."date" - t."date") <= ${DUPLICATE_SPEND_DAY_WINDOW}::integer
       AND (
            ${cents(sql`o."cost"`)} = ${cents(sql`t."expenseTotal"`)}
         OR ${cents(sql`o."cost"`)} = ${cents(sql`t."statedTotal"`)}
       )
      JOIN ${expense} le
        ON le."purchaseId" = t."id" AND ${notDeleted("le")}
      LEFT JOIN ${product} pd
        ON pd."id" = le."productId" AND ${notDeleted("pd")}
      GROUP BY
        o.id, t.id, o."shortcode", o."name", o."cost", o."date",
        t."shortcode", t."vendorName", t."vendorId", t."date",
        t."expenseTotal", t."statedTotal", t."expenseCount"
    ),
    ranked AS (
      SELECT
        pair.*,
        row_number() OVER (
          PARTITION BY "id" ORDER BY "nameSimilarity" DESC, "dayDelta", "purchaseEntityId"
        ) AS "rn",
        (count(*) OVER (PARTITION BY "id") - 1)::int AS "alternateMatchCount"
      FROM pair
      WHERE "nameSimilarity" >= ${DUPLICATE_SPEND_NAME_SIMILARITY}
    )
    SELECT * FROM ranked WHERE "rn" = 1 ORDER BY abs("cost") DESC
  `;
};

/**
 * Candidate Purchase-vs-Purchase duplicates across same-order-id, same-vendor,
 * similar-vendor, and cross-vendor bank-lump vs unsettled-order pairs.
 * Anchors each pair on the canonical secondary Purchase so every pair surfaces
 * once (while keeping up to 5 ranked peers so `distinct` decisions fall through).
 */
export const duplicatePurchaseCandidatesSql = (
  purchaseIds?: readonly string[],
) => sql`
  WITH target_ids AS (
    SELECT
      p.id,
      p.date,
      lower(regexp_replace(COALESCE(p."orderId", ''), '[^a-zA-Z0-9]', '', 'g')) AS norm_oid
    FROM ${purchase} p
    WHERE ${notDeleted("p")}
      AND p.date IS NOT NULL
      ${purchaseIds ? sql`AND p.id = ANY(${columnArrayParam(purchaseIds)}::uuid[])` : sql``}
  ),
  scope_purchases AS (
    SELECT
      p.id,
      p.shortcode,
      p."vendorId",
      v.name AS "vendorName",
      p.date,
      p."orderId",
      lower(regexp_replace(COALESCE(p."orderId", ''), '[^a-zA-Z0-9]', '', 'g')) AS norm_oid,
      p."createdAt",
      COALESCE(
        p."statedTotalMinor",
        COALESCE(sum(e."costMinor"), 0)
      )::bigint AS eff_total,
      count(e.id)::int AS exp_cnt,
      (
        SELECT count(*)::int
        FROM ${financialTransactionAllocation} a
        WHERE a."purchaseId" = p.id AND ${notDeleted("a")}
      ) AS tx_cnt,
      (
        SELECT array_agg(DISTINCT a."transactionId")
        FROM ${financialTransactionAllocation} a
        WHERE a."purchaseId" = p.id AND ${notDeleted("a")}
      ) AS tx_ids
    FROM ${purchase} p
    LEFT JOIN ${vendor} v
      ON v.id = p."vendorId" AND ${notDeleted("v")}
    LEFT JOIN ${expense} e
      ON e."purchaseId" = p.id AND ${notDeleted("e")}
    WHERE ${notDeleted("p")}
      AND p.date IS NOT NULL
      AND (
        EXISTS (
          SELECT 1 FROM target_ids t
          WHERE p.id = t.id
            OR (p.date BETWEEN t.date - ${DUPLICATE_SPEND_DAY_WINDOW}::integer
                           AND t.date + ${DUPLICATE_SPEND_DAY_WINDOW}::integer)
            OR (
              t.norm_oid <> ''
              AND lower(regexp_replace(COALESCE(p."orderId", ''), '[^a-zA-Z0-9]', '', 'g')) = t.norm_oid
            )
        )
      )
    GROUP BY
      p.id, p.shortcode, p."vendorId", v.name, p.date, p."orderId", p."createdAt", p."statedTotalMinor"
  ),
  pair AS (
    SELECT
      a.id AS "purchaseEntityId",
      a.shortcode AS "purchaseId",
      b.id AS "peerPurchaseEntityId",
      b.shortcode AS "peerPurchaseId",
      a."vendorName",
      b."vendorName" AS "peerVendorName",
      (a.eff_total::numeric / 100.0)::double precision AS "amount",
      a.date::text AS "purchaseDate",
      b.date::text AS "peerDate",
      abs(a.date - b.date)::int AS "dayDelta",
      CASE
        WHEN a.norm_oid <> '' AND a.norm_oid = b.norm_oid THEN 'same_order_id'
        WHEN a."vendorId" IS NOT NULL AND a."vendorId" = b."vendorId" THEN 'same_vendor'
        WHEN COALESCE(a."vendorName", '') <> ''
          AND COALESCE(b."vendorName", '') <> ''
          AND greatest(
            word_similarity(a."vendorName", b."vendorName"),
            word_similarity(b."vendorName", a."vendorName")
          ) >= ${DUPLICATE_PURCHASE_VENDOR_SIMILARITY}
          THEN 'similar_vendor'
        ELSE 'cross_vendor_lump'
      END AS "matchKind",
      CASE
        WHEN a.norm_oid <> '' AND a.norm_oid = b.norm_oid THEN 0
        WHEN a."vendorId" IS NOT NULL AND a."vendorId" = b."vendorId" THEN 1
        WHEN COALESCE(a."vendorName", '') <> ''
          AND COALESCE(b."vendorName", '') <> ''
          AND greatest(
            word_similarity(a."vendorName", b."vendorName"),
            word_similarity(b."vendorName", a."vendorName")
          ) >= ${DUPLICATE_PURCHASE_VENDOR_SIMILARITY}
          THEN 2
        ELSE 3
      END AS match_rank
    FROM scope_purchases a
    JOIN scope_purchases b
      ON a.id <> b.id
     AND a.eff_total = b.eff_total
     AND a.eff_total <> 0
     ${purchaseIds ? sql`AND a.id = ANY(${columnArrayParam(purchaseIds)}::uuid[])` : sql``}
     -- Strict canonical direction: b is the higher-priority keeper so each pair anchors once on a.
     AND (
       (b.norm_oid <> '') > (a.norm_oid <> '')
       OR (
         (b.norm_oid <> '') = (a.norm_oid <> '')
         AND (
           b.exp_cnt > a.exp_cnt
           OR (
             b.exp_cnt = a.exp_cnt
             AND (
               b.tx_cnt > a.tx_cnt
               OR (
                 b.tx_cnt = a.tx_cnt
                 AND (
                   b."createdAt" < a."createdAt"
                   OR (b."createdAt" = a."createdAt" AND b.id < a.id)
                 )
               )
             )
           )
         )
       )
     )
     -- Two purchases settled by disjoint bank transactions are separate proven charges.
     AND NOT (a.tx_cnt > 0 AND b.tx_cnt > 0 AND NOT (a.tx_ids && b.tx_ids))
     -- Distinct printed order IDs prove separate orders.
     AND NOT (a.norm_oid <> '' AND b.norm_oid <> '' AND a.norm_oid <> b.norm_oid)
     AND (
       (a.norm_oid <> '' AND a.norm_oid = b.norm_oid)
       OR (
         a."vendorId" IS NOT NULL
         AND a."vendorId" = b."vendorId"
         AND abs(a.date - b.date) <= ${DUPLICATE_SPEND_DAY_WINDOW}::integer
       )
       OR (
         a."vendorId" IS DISTINCT FROM b."vendorId"
         AND abs(a.date - b.date) <= ${DUPLICATE_PURCHASE_SIMILAR_VENDOR_DAYS}::integer
         AND COALESCE(a."vendorName", '') <> ''
         AND COALESCE(b."vendorName", '') <> ''
         AND greatest(
           word_similarity(a."vendorName", b."vendorName"),
           word_similarity(b."vendorName", a."vendorName")
         ) >= ${DUPLICATE_PURCHASE_VENDOR_SIMILARITY}
       )
       OR (
         a."vendorId" IS DISTINCT FROM b."vendorId"
         AND abs(a.date - b.date) <= ${DUPLICATE_PURCHASE_CROSS_VENDOR_LUMP_DAYS}::integer
         AND abs(a.eff_total) >= ${DUPLICATE_PURCHASE_LUMP_MIN_MINOR}
         AND (
           abs(a.eff_total) % 100 NOT IN (0, 99)
           OR (abs(a.eff_total) >= ${DUPLICATE_PURCHASE_ROUND_LUMP_MIN_MINOR} AND abs(a.date - b.date) <= 1)
         )
         AND (
           (a.tx_cnt > 0 AND a.exp_cnt = 1 AND a."orderId" IS NULL AND b.tx_cnt = 0)
           OR (b.tx_cnt > 0 AND b.exp_cnt = 1 AND b."orderId" IS NULL AND a.tx_cnt = 0)
         )
       )
     )
  ),
  ranked AS (
    SELECT
      pair.*,
      row_number() OVER (
        PARTITION BY "purchaseEntityId"
        ORDER BY match_rank ASC, "dayDelta" ASC, "peerPurchaseEntityId" ASC
      ) AS rn
    FROM pair
  )
  SELECT
    "purchaseEntityId",
    "purchaseId",
    "peerPurchaseEntityId",
    "peerPurchaseId",
    "vendorName",
    "peerVendorName",
    "amount",
    "purchaseDate",
    "peerDate",
    "dayDelta",
    "matchKind"
  FROM ranked
  WHERE rn <= ${DUPLICATE_PURCHASE_MAX_PEERS_PER_SCOPE}
  ORDER BY abs("amount") DESC, "purchaseEntityId" ASC, rn ASC
`;
