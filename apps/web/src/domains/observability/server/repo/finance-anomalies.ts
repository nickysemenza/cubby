import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import {
  financeAnomalies,
  type FinanceAnomalies,
  type FinanceAnomaliesInput,
} from "@cubby/schemas/observability";
import { sql } from "drizzle-orm";

import {
  activeHouseholdMembersSql,
  buildExpenseContributionWeightsSql,
  checkDirtyExpenseContributions,
  hasGuestExpenseAttribution,
} from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { reportRows } from "~/domains/observability/server/repo/query";
import {
  UNATTRIBUTED_BENEFICIARY_BUCKET,
  UNATTRIBUTED_FUNDER_BUCKET,
} from "~/domains/plot/server/expense-drill";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";

const MIN_BILL_CADENCE_DAYS = 7;
const MAX_MISSED_CYCLES = 3;

export async function readFinanceAnomalies(
  db: Database,
  now = new Date(),
  input?: FinanceAnomaliesInput,
): Promise<FinanceAnomalies> {
  const today = sql`${householdLocalDate(now)}::date`;
  const shape = financeAnomalies.shape;
  const attributionParties = input?.attributionParties;
  const hasPartyScope = Boolean(
    attributionParties && attributionParties.length > 0,
  );
  const role = input?.attributionRole ?? "beneficiary";
  const effectiveHouseholdSplit = Boolean(input?.effectiveHouseholdSplit);

  let scopedExpenseCentsSql: ReturnType<typeof sql> | null = null;
  const needGuestExclusion =
    !hasPartyScope && (await hasGuestExpenseAttribution(db, role));
  if (hasPartyScope || needGuestExclusion) {
    const scope = { includeFuture: false };
    const dirty = await checkDirtyExpenseContributions(db, scope);
    const weightsSql = buildExpenseContributionWeightsSql({
      role,
      scope,
      dirty,
      unattributedKey:
        role === "beneficiary"
          ? UNATTRIBUTED_BENEFICIARY_BUCKET
          : UNATTRIBUTED_FUNDER_BUCKET,
      unattributedLabel:
        role === "beneficiary" ? "Unattributed" : "Unknown funder",
    });
    const guestKind = ledgerPartyKind.enum.guest;
    const householdKind = ledgerPartyKind.enum.household;
    const memberKind = ledgerPartyKind.enum.member;
    const partyPredicate =
      hasPartyScope && attributionParties
        ? sql`WHERE a."partyKind" IS DISTINCT FROM ${guestKind} AND a."partyKey" = ANY(${textArrayParam(attributionParties)})`
        : sql`WHERE a."partyKind" IS DISTINCT FROM ${guestKind}`;
    const allocatedCtes = effectiveHouseholdSplit
      ? sql`
      effective_members AS MATERIALIZED (${activeHouseholdMembersSql()}),
      allocated AS (
        SELECT
          "expenseId",
          "purchaseId",
          "spendingCategoryId",
          date,
          "partyKey",
          min("partyKind") AS "partyKind",
          (
            CASE WHEN cost_cents < 0 THEN -1 ELSE 1 END
            * sum(abs_party_cents)
          )::bigint AS party_cents
        FROM (
          SELECT
            ra."expenseId",
            ra."purchaseId",
            ra."spendingCategoryId",
            ra.date,
            ra.cost_cents,
            ra."partyKey",
            ra."partyKind",
            ra.abs_party_cents
          FROM raw_allocated ra
          WHERE ra."partyKind" IS DISTINCT FROM ${householdKind}
             OR NOT EXISTS (SELECT 1 FROM effective_members)
          UNION ALL
          SELECT
            ra."expenseId",
            ra."purchaseId",
            ra."spendingCategoryId",
            ra.date,
            ra.cost_cents,
            em._member_key AS "partyKey",
            ${memberKind}::text AS "partyKind",
            (
              (ra.abs_party_cents / em._member_count)
              + CASE WHEN em._member_rank <= (ra.abs_party_cents % em._member_count) THEN 1 ELSE 0 END
            )::bigint AS abs_party_cents
          FROM raw_allocated ra
          CROSS JOIN effective_members em
          WHERE ra."partyKind" = ${householdKind}
        ) expanded
        GROUP BY "expenseId", "purchaseId", "spendingCategoryId", date, cost_cents, "partyKey"
      )`
      : sql`
      allocated AS (
        SELECT
          "expenseId",
          "purchaseId",
          "spendingCategoryId",
          date,
          "partyKey",
          "partyKind",
          (
            CASE WHEN cost_cents < 0 THEN -1 ELSE 1 END
            * abs_party_cents
          )::bigint AS party_cents
        FROM raw_allocated
      )`;
    scopedExpenseCentsSql = sql`
      WITH w AS (${weightsSql}),
      wt AS (
        SELECT
          e.id AS "expenseId",
          e."purchaseId",
          e."spendingCategoryId",
          e.date,
          e."costMinor"::bigint AS cost_cents,
          w."partyKey",
          w."partyKind",
          w.weight::numeric AS weight,
          sum(w.weight::numeric) OVER (PARTITION BY e.id) AS total_weight
        FROM "Expense" e
        JOIN w ON w."expenseId" = e.id
        WHERE ${notDeleted("e")} AND NOT e.future AND e."costMinor" IS NOT NULL
      ),
      based AS (
        SELECT
          wt.*,
          floor(abs(wt.cost_cents)::numeric * wt.weight / wt.total_weight)::bigint AS base_cents,
          mod(abs(wt.cost_cents)::numeric * wt.weight, wt.total_weight) AS rem
        FROM wt
      ),
      ranked AS (
        SELECT
          b.*,
          sum(b.base_cents) OVER (PARTITION BY b."expenseId") AS assigned_cents,
          row_number() OVER (
            PARTITION BY b."expenseId"
            ORDER BY b.rem DESC, b."partyKey" ASC
          ) AS rem_rank
        FROM based b
      ),
      raw_allocated AS (
        SELECT
          r."expenseId",
          r."purchaseId",
          r."spendingCategoryId",
          r.date,
          r.cost_cents,
          r."partyKey",
          r."partyKind",
          (
            r.base_cents + CASE
              WHEN r.rem_rank <= abs(r.cost_cents) - r.assigned_cents THEN 1
              ELSE 0
            END
          )::bigint AS abs_party_cents
        FROM ranked r
      ),
      ${allocatedCtes}
      SELECT
        a."expenseId",
        a."purchaseId",
        a."spendingCategoryId",
        a.date,
        sum(a.party_cents)::bigint AS cents
      FROM allocated a
      ${partyPredicate}
      GROUP BY a."expenseId", a."purchaseId", a."spendingCategoryId", a.date
    `;
  }

  const settled = sql`FROM "FinancialTransactionAllocation" a JOIN "FinancialTransaction" t ON t.id=a."transactionId" AND ${notDeleted("t")}
    WHERE a."purchaseId"=p.id AND ${notDeleted("a")} AND t.status IN (${financialTransactionStatus.enum.observed},${financialTransactionStatus.enum.posted})`;
  const lines = scopedExpenseCentsSql
    ? sql`SELECT se."purchaseId",sum(se.cents) AS cents FROM (${scopedExpenseCentsSql}) se GROUP BY se."purchaseId"`
    : sql`SELECT e."purchaseId",sum(e."costMinor") AS cents FROM "Expense" e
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
    scopedExpenseCentsSql
      ? sql`WITH spending AS (
          SELECT coalesce(se."spendingCategoryId",p."spendingCategoryId") AS category,coalesce(se.date,p.date) AS day,se.cents AS cents
          FROM (${scopedExpenseCentsSql}) se LEFT JOIN "Purchase" p ON p.id=se."purchaseId" AND ${notDeleted("p")}
        ), periods AS (SELECT category,coalesce(sum(cents) FILTER (WHERE day>${today}-30),0) AS recent,
          coalesce(sum(cents) FILTER (WHERE day<=${today}-30),0)/3.0 AS baseline FROM spending
          WHERE day>${today}-120 AND day<=${today} GROUP BY category)
        SELECT c.shortcode AS "categoryShortcode",c.name AS "categoryName",recent::float8 AS "current30dCents",
          round(baseline)::float8 AS "trailingAvgCents",round(100*(recent-baseline)/nullif(baseline,0),1)::float8 AS "deltaPct"
        FROM periods JOIN "SpendingCategory" c ON c.id=category AND ${notDeleted("c")}
        WHERE baseline>0 AND recent>=1.35*baseline AND recent-baseline>=5000 ORDER BY "deltaPct" DESC,c.shortcode`
      : sql`WITH spending AS (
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
    hasPartyScope
      ? sql`SELECT p.shortcode AS "purchaseShortcode",v.name AS "vendorName",p.date::text AS "purchasedAt",
          coalesce(l.cents,0)::float8 AS "totalCents",${today}-p.date AS "daysOpen"
          FROM "Purchase" p JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")}
          JOIN (${lines}) l ON l."purchaseId"=p.id WHERE ${notDeleted("p")} AND p.date<${today}-14
          AND NOT EXISTS(SELECT 1 ${settled}) ORDER BY p.date,p.shortcode`
      : scopedExpenseCentsSql
        ? sql`SELECT p.shortcode AS "purchaseShortcode",v.name AS "vendorName",p.date::text AS "purchasedAt",
            coalesce(l.cents,0)::float8 AS "totalCents",${today}-p.date AS "daysOpen"
            FROM "Purchase" p JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")}
            LEFT JOIN (${lines}) l ON l."purchaseId"=p.id WHERE ${notDeleted("p")} AND p.date<${today}-14
            AND (l."purchaseId" IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM "Expense" e WHERE e."purchaseId"=p.id AND ${notDeleted("e")} AND NOT e.future AND e."costMinor" IS NOT NULL
            ))
            AND NOT EXISTS(SELECT 1 ${settled}) ORDER BY p.date,p.shortcode`
        : sql`SELECT p.shortcode AS "purchaseShortcode",v.name AS "vendorName",p.date::text AS "purchasedAt",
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
