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

const DUPLICATE_SPEND_NAME_SIMILARITY = 0.15;
export const DUPLICATE_SPEND_DAY_WINDOW = 7;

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
