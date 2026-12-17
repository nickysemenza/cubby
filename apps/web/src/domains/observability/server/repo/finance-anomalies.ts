import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import {
  financeAnomalies,
  type FinanceAnomalies,
} from "@cubby/schemas/observability";
import { sql } from "drizzle-orm";

import { reportRows } from "~/domains/observability/server/repo/query";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";

const MIN_BILL_CADENCE_DAYS = 7;
const MAX_MISSED_CYCLES = 3;

export async function readFinanceAnomalies(
  db: Database,
  now = new Date(),
): Promise<FinanceAnomalies> {
  const today = sql`${householdLocalDate(now)}::date`;
  const shape = financeAnomalies.shape;
  const settled = sql`FROM "FinancialTransactionAllocation" a JOIN "FinancialTransaction" t ON t.id=a."transactionId" AND ${notDeleted("t")}
    WHERE a."purchaseId"=p.id AND ${notDeleted("a")} AND t.status IN (${financialTransactionStatus.enum.observed},${financialTransactionStatus.enum.posted})`;
  const lines = sql`SELECT e."purchaseId",sum(e."costMinor") AS cents FROM "Expense" e
    WHERE ${notDeleted("e")} AND NOT e.future GROUP BY e."purchaseId"`;
  const missingRecurringBills = await reportRows(
    db,
    shape.missingRecurringBills.element,
    sql`WITH days AS (
      SELECT p."vendorId",p.date,sum(l.cents) AS cents FROM "Purchase" p JOIN (${lines}) l ON l."purchaseId"=p.id
      WHERE ${notDeleted("p")} AND p.date<=${today} GROUP BY 1,2 HAVING sum(l.cents)>0
    ), intervals AS (SELECT *,date-lag(date) OVER (PARTITION BY "vendorId" ORDER BY date) AS gap FROM days),
    cadences AS (SELECT "vendorId",max(date) AS last,round(avg(gap))::int AS cadence,
      min(gap) AS shortest,max(gap) AS longest,round(percentile_cont(0.5) WITHIN GROUP (ORDER BY cents))::float8 AS typical
      FROM intervals GROUP BY 1 HAVING count(*)>=3)
    SELECT v.shortcode AS "vendorShortcode",v.name AS "vendorName",c.cadence AS "cadenceDays",${today}-c.last AS "daysSinceLast",c.typical AS "typicalCents"
    FROM cadences c JOIN "Vendor" v ON v.id=c."vendorId" AND ${notDeleted("v")}
    WHERE c.shortest>=c.cadence-greatest(1,c.cadence*0.15) AND c.longest<=c.cadence+greatest(1,c.cadence*0.15)
    AND ${today}-c.last>c.cadence ORDER BY "daysSinceLast" DESC,v.shortcode`,
  );
  const categorySpikes = await reportRows(
    db,
    shape.categorySpikes.element,
    sql`WITH spending AS (
      SELECT coalesce(e."spendingCategoryId",p."spendingCategoryId") AS category,coalesce(e.date,p.date) AS day,e."costMinor" AS cents
      FROM "Expense" e LEFT JOIN "Purchase" p ON p.id=e."purchaseId" AND ${notDeleted("p")}
      WHERE ${notDeleted("e")} AND NOT e.future
    ), periods AS (SELECT category,coalesce(sum(cents) FILTER (WHERE day>${today}-30),0) AS recent,
      coalesce(sum(cents) FILTER (WHERE day<=${today}-30),0)/3.0 AS baseline FROM spending
      WHERE day>${today}-120 AND day<=${today} GROUP BY category)
    SELECT c.shortcode AS "categoryShortcode",c.name AS "categoryName",recent::float8 AS "current30dCents",
      round(baseline)::float8 AS "trailingAvgCents",round(100*(recent-baseline)/nullif(baseline,0),1)::float8 AS "deltaPct"
    FROM periods JOIN "SpendingCategory" c ON c.id=category AND ${notDeleted("c")}
    WHERE baseline>0 AND recent>=1.35*baseline AND recent-baseline>=5000 ORDER BY "deltaPct" DESC,c.shortcode`,
  );
  const unsettledPurchases = await reportRows(
    db,
    shape.unsettledPurchases.element,
    sql`SELECT p.shortcode AS "purchaseShortcode",v.name AS "vendorName",p.date::text AS "purchasedAt",
      coalesce(l.cents,0)::float8 AS "totalCents",${today}-p.date AS "daysOpen"
      FROM "Purchase" p JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")}
      LEFT JOIN (${lines}) l ON l."purchaseId"=p.id WHERE ${notDeleted("p")} AND p.date<${today}-14
      AND NOT EXISTS(SELECT 1 ${settled}) ORDER BY p.date,p.shortcode`,
  );
  const unmatchedSettlements = await reportRows(
    db,
    shape.unmatchedSettlements.element,
    sql`SELECT t.shortcode AS "transactionShortcode",coalesce(t."rawDescription",t.merchant,t.shortcode) AS description,
      coalesce(t."postedDate",t."transactionDate")::text AS "postedAt",t."amountMinor"::float8 AS "amountCents",${today}-coalesce(t."postedDate",t."transactionDate") AS "daysOpen"
      FROM "FinancialTransaction" t WHERE ${notDeleted("t")} AND t.kind=${financialTransactionKind.enum.purchase}
      AND t.status IN (${financialTransactionStatus.enum.observed},${financialTransactionStatus.enum.posted})
      AND coalesce(t."postedDate",t."transactionDate")<${today}-7
      AND NOT EXISTS(SELECT FROM "FinancialTransactionAllocation" a JOIN "Purchase" p ON p.id=a."purchaseId" AND ${notDeleted("p")} WHERE a."transactionId"=t.id AND ${notDeleted("a")})
      AND NOT EXISTS(SELECT FROM "Expense" e WHERE e."bookingTransactionCode"=t.shortcode AND ${notDeleted("e")})
      ORDER BY "daysOpen" DESC,t.shortcode`,
  );
  return {
    // Short runs of purchases can be regular during a trip. After several
    // missed cycles, a formerly regular bill is less likely to still be due.
    missingRecurringBills: missingRecurringBills.filter(
      (bill) =>
        bill.cadenceDays >= MIN_BILL_CADENCE_DAYS &&
        bill.daysSinceLast <= bill.cadenceDays * MAX_MISSED_CYCLES,
    ),
    categorySpikes,
    unsettledPurchases,
    unmatchedSettlements,
  };
}
