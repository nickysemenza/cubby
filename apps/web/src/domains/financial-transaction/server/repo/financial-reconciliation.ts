import type { DataCheck } from "@cubby/schemas/data-quality";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import type { FinancialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";
import {
  financialTransactionStatus,
  purchaseSettlementKinds,
} from "@cubby/schemas/financial-transaction";
import {
  financialTransactionItemization,
  type FinancialTransactionItemization,
  financialTransactionKind,
} from "@cubby/schemas/financial-transaction-fields";
import { expenseCreateInput } from "@cubby/schemas/project";
import { cents, round2 } from "@cubby/schemas/values/money";
import { and, eq, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { unpricedForeignExpenseSql } from "~/domains/purchase-money/server/repo/writer-policy";
import {
  purchaseAcceptedReceiptCtes,
  purchaseListsItemsSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import type { PurchaseFinancialAggregate } from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { related } from "~/server/db/helpers/related";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";

import { allocationIntegrityDefectSql } from "./financial-allocation-integrity";

export { allocationIntegrityDefectSql };

import { liveAliasSqlText } from "~/server/lib/live-row";

/**
 * The settlement-side aggregate every caller gets verbatim from
 * `loadPurchaseFinancialAggregates`, plus the two expense-side fields each
 * caller derives itself.
 *
 * Spelled as an intersection with `PurchaseFinancialAggregate` rather than
 * restating its six fields: all three call sites spread `...financial` straight
 * in, so the loader's shape and this function's shape cannot drift apart
 * without a compile error.
 */
export type FinancialReconciliationInput = PurchaseFinancialAggregate & {
  /** Incurred Expense total, excluding planned payments. */
  settleableExpenseTotal: number;
  /** Unpriced rows among the incurred expenses — same exclusion, same reason. */
  settleableUnpricedExpenseCount: number;
};

/**
 * The `settleableExpenseTotal` / `settleableUnpricedExpenseCount` above as
 * correlated scalars over `purchaseId` (the enclosing query's Purchase id,
 * e.g. `outer(purchase.id)`), so the "INCURRED spend only" rule has one
 * definition instead of one per query shape.
 *
 * **Contract: the enclosing query owns Purchase liveness.** These fragments
 * filter Expense liveness and the incurred-only rule, and nothing else — a
 * correlated scalar can only ever return a number, so it has no way to *drop* a
 * soft-deleted purchase's row. Every caller already restricts to live purchases
 * in its own WHERE or join.
 *
 * `repo/expense/match.ts` deliberately does NOT use these; see the note there.
 */
/** Minor units to exact dollars for the dollar-shaped settlement read. */
const vendorExpenseCost = (cost: SQL) => sql`${cost}::numeric / 100`;

const incurredExpenses = (purchaseId: SQL) =>
  related(expense, (e) => eq(e.purchaseId, purchaseId)).where((e) =>
    actualExpense(e.future),
  );

export const incurredExpenseCount = (purchaseId: SQL) =>
  incurredExpenses(purchaseId).count();

export const unpricedIncurredExpenseCount = (purchaseId: SQL) =>
  incurredExpenses(purchaseId)
    .where((e) => isNull(e.cost))
    .count();

export const settleableExpenseTotal = (purchaseId: SQL) =>
  incurredExpenses(purchaseId).sum((e) => vendorExpenseCost(e.cost));

const blocksSettlementPricing = (
  line: Parameters<typeof unpricedForeignExpenseSql>[0],
  acceptedLines?: SQL,
) =>
  sql`${line.cost} IS NULL AND NOT ${unpricedForeignExpenseSql(line, acceptedLines)}`;

export const settleableUnpricedExpenseCount = (purchaseId: SQL) =>
  incurredExpenses(purchaseId)
    .where((e) =>
      blocksSettlementPricing({
        id: sql`${e.id}`,
        purchaseId: sql`${e.purchaseId}`,
        lineKind: sql`${e.lineKind}`,
        cost: sql`${e.cost}`,
      }),
    )
    .count();

/** Incurred vendor-only net total for sorting by the size of a reconciliation gap. */
export const vendorExpenseTotal = (purchaseId: SQL) =>
  incurredExpenses(purchaseId)
    .where((line) => eq(line.economicRole, VENDOR_ROLE))
    .sum((line) => vendorExpenseCost(line.cost));

/**
 * A `WITH` list ending in `classified`, one row per live Expense: its charge or
 * refund `side` in exact parity with `classifyPurchaseExpenseSides` in
 * `expense-side.ts`. A planned (`future`) line is kept for plain counts but is
 * `out_of_scope`: it neither covers the receipt nor makes a credit a refund.
 * Each window is scoped to one requested purchase.
 */
export const classifiedVendorExpenses = (
  requested: (purchaseId: SQL) => SQL,
) => {
  const refundKind = sqlEnumConstant(financialTransactionKind, "refund");
  const chargeKinds = sqlEnumList(financialTransactionKind, [
    "purchase",
    "adjustment",
    "fee",
  ]);
  const voidStatus = sqlEnumConstant(financialTransactionStatus, "void");
  const discountLine = sqlEnumConstant(expenseLineKindSchema, "discount");
  const feeLine = sqlEnumConstant(expenseLineKindSchema, "fee");
  const covered = sql`lines."initialChargeMinor" = lines."statedMinor"`;
  const datedAfterPurchase = sql`lines.date > lines."purchaseDate"`;
  const vendor = sql`lines."economicRole" = ${VENDOR_ROLE}`;
  const charge = sql`lines.side = 'charge'`;

  return sql`
    WITH expense_lines AS (
      SELECT line.id, line."purchaseId", line.date, line."costMinor", line."sourceCostMinor",
        line."sourceCurrency", line."economicRole", line."lineKind", line.future,
        order_row.date AS "purchaseDate",
        CASE WHEN order_row."sourceCurrency" IS NULL THEN order_row."statedTotalMinor"
             WHEN order_row."sourceStatedTotalMinor" IS NOT NULL THEN order_row."sourceStatedTotalMinor"
             ELSE NULL END AS "statedMinor",
        CASE WHEN order_row."sourceCurrency" IS NOT NULL AND line."sourceCurrency" = order_row."sourceCurrency"
             THEN line."sourceCostMinor" END AS "orderCurrencyCost",
        CASE WHEN order_row."sourceCurrency" IS NOT NULL
                  AND line."sourceCurrency" = order_row."sourceCurrency"
                  AND line."sourceCostMinor" IS NOT NULL THEN line."sourceCostMinor"
             ELSE line."costMinor" END AS amount,
        (order_row."sourceCurrency" IS NULL) AS domestic,
        (order_row."sourceCurrency" IS NOT NULL AND order_row."sourceStatedTotalMinor" IS NOT NULL) AS "foreignStated",
        booking.kind AS "bookingKind",
        EXISTS (
          SELECT 1 FROM "LedgerSourceClaim" claim
          WHERE claim."expenseId" = line.id
            AND ${notDeleted("claim")}
            AND (claim."normalizedEvidence"->>'occurredOn') IS NOT NULL
            AND order_row.date IS NOT NULL
            AND (claim."normalizedEvidence"->>'occurredOn') > order_row.date::text
        ) AS "hasLaterClaimDate",
        EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" paired_alloc
          WHERE paired_alloc."purchaseId" = order_row.id
            AND paired_alloc."transactionId" = booking.id
            AND ${notDeleted("paired_alloc")}
            AND line."costMinor" < 0
            AND paired_alloc."amountMinor" = line."costMinor"
        ) AS "isRefundPaired",
        EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" allocation
          JOIN "FinancialTransaction" refund ON refund.id = allocation."transactionId"
            AND ${notDeleted("refund")} AND refund.kind = ${refundKind} AND refund.status <> ${voidStatus}
          WHERE allocation."purchaseId" = order_row.id AND ${notDeleted("allocation")}
        ) AS "hasRefundAllocation",
        EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" charge_alloc
          JOIN "FinancialTransaction" charge_tx ON charge_tx.id = charge_alloc."transactionId"
            AND ${notDeleted("charge_tx")} AND charge_tx.kind IN (${chargeKinds}) AND charge_tx.status <> ${voidStatus}
          WHERE charge_alloc."purchaseId" = order_row.id AND ${notDeleted("charge_alloc")}
            AND charge_alloc."amountMinor" > 0
        ) AS "hasPositiveChargeAllocation"
      FROM "Expense" line
      JOIN "Purchase" order_row ON order_row.id = line."purchaseId" AND ${notDeleted("order_row")}
      LEFT JOIN "FinancialTransaction" booking ON booking.shortcode = line."bookingTransactionCode"
        AND ${notDeleted("booking")} AND booking.status <> ${voidStatus}
      WHERE ${notDeleted("line")} AND ${requested(sql`line."purchaseId"`)}
    ), initial_sides AS (
      SELECT lines.*, CASE
        WHEN NOT (${vendor}) OR lines.future THEN 'out_of_scope'
        WHEN lines."bookingKind" = ${refundKind} OR lines."isRefundPaired" THEN 'refund_side'
        WHEN lines."bookingKind" IN (${chargeKinds}) THEN 'charge'
        WHEN lines."bookingKind" IS NOT NULL THEN 'out_of_scope'
        WHEN lines.amount < 0 AND lines."lineKind" <> ${discountLine} THEN 'deferred_negative'
        WHEN lines.amount > 0 AND lines."lineKind" = ${discountLine} THEN 'refund_side'
        WHEN lines.amount > 0 AND lines."lineKind" = ${feeLine} THEN 'deferred_fee'
        ELSE 'charge'
      END AS side,
      CASE WHEN lines.domestic THEN lines."costMinor"
           WHEN lines."foreignStated" THEN lines."orderCurrencyCost"
           ELSE NULL END AS "receiptCost"
      FROM expense_lines lines
    ), initial_totals AS (
      SELECT lines.*,
        coalesce(sum(lines."receiptCost") FILTER (WHERE ${charge})
          OVER (PARTITION BY lines."purchaseId"), 0) AS "initialChargeMinor",
        coalesce(bool_or(${charge}) OVER (PARTITION BY lines."purchaseId"), false) AS "hasInitialChargeLine"
      FROM initial_sides lines
    ), refund_sides AS (
      SELECT lines.*, CASE
        WHEN lines.side <> 'deferred_negative' THEN lines.side
        WHEN lines."hasRefundAllocation" OR ${datedAfterPurchase} OR lines."hasLaterClaimDate"
          OR (lines."receiptCost" IS NOT NULL AND ${covered})
          OR NOT (
            lines."hasInitialChargeLine"
            OR lines."hasPositiveChargeAllocation"
            OR (lines."statedMinor" IS NOT NULL AND lines."statedMinor" > 0)
          ) THEN 'refund_side'
        ELSE 'charge'
      END AS "resolvedSide"
      FROM initial_totals lines
    ), refund_totals AS (
      SELECT lines.*,
        bool_or(lines."resolvedSide" = 'refund_side') OVER by_purchase AS "hasRefundLine",
        min(lines.date) FILTER (WHERE lines."resolvedSide" = 'refund_side') OVER by_purchase AS "firstRefundDate",
        coalesce(sum(lines."receiptCost") FILTER (WHERE lines."resolvedSide" = 'charge')
          OVER by_purchase, 0) AS "chargeMinorBeforeFees"
      FROM refund_sides lines
      WINDOW by_purchase AS (PARTITION BY lines."purchaseId")
    ), classified AS (
      SELECT lines.id, lines."purchaseId", lines."costMinor", lines."sourceCostMinor",
        lines."sourceCurrency", lines."economicRole", lines."lineKind", lines.future,
        lines.amount, CASE
          WHEN lines."resolvedSide" <> 'deferred_fee' THEN lines."resolvedSide"
          WHEN (lines."hasRefundAllocation" OR lines."hasRefundLine") AND (
            (${datedAfterPurchase} AND (lines."firstRefundDate" IS NULL OR lines.date >= lines."firstRefundDate"))
            OR (lines."receiptCost" IS NOT NULL AND lines."chargeMinorBeforeFees" = lines."statedMinor")
          ) THEN 'refund_side'
          ELSE 'charge'
        END AS side
      FROM refund_totals lines
    )`;
};

/**
 * Totals over each requested purchase's classified Expense lines. Only
 * `expenseCount` includes planned lines: a purchase that has them is not empty.
 */
export const vendorExpenseAggregate = (
  requested: (purchaseId: SQL) => SQL,
  grouped = false,
) => {
  const feeLine = sqlEnumConstant(expenseLineKindSchema, "fee");
  const incurred = sql.raw(actualExpenseSql("lines"));
  const vendor = sql`lines."economicRole" = ${VENDOR_ROLE} AND ${incurred}`;
  const charge = sql`lines.side = 'charge'`;
  const sumDollars = (condition: SQL) =>
    sql`(coalesce(sum(lines."costMinor") FILTER (WHERE ${condition}), 0) / 100.0)::double precision`;

  return sql`
    ${classifiedVendorExpenses(requested)}
    SELECT ${grouped ? sql`lines."purchaseId",` : sql.empty()}
      count(*)::int AS "expenseCount",
      count(*) FILTER (
        WHERE ${incurred}
          AND ${blocksSettlementPricing({
            id: sql`lines.id`,
            purchaseId: sql`lines."purchaseId"`,
            lineKind: sql`lines."lineKind"`,
            cost: sql`lines."costMinor"`,
          })}
      )::int AS "settleableUnpricedCount",
      ${sumDollars(incurred)} AS "settleableTotal",
      ${sumDollars(vendor)} AS "vendorTotal",
      ${sumDollars(charge)} AS "vendorGrossTotal",
      ${sumDollars(sql`${charge} AND lines."lineKind" = ${feeLine} AND lines."sourceCostMinor" IS NULL`)} AS "vendorChargeUsdNativeFeeTotal",
      count(*) FILTER (WHERE lines.side = 'refund_side' AND lines.amount < 0)::int AS "vendorRefundCount",
      count(*) FILTER (WHERE ${vendor})::int AS "vendorCount",
      count(*) FILTER (WHERE ${vendor} AND lines."costMinor" IS NULL)::int AS "vendorUnpricedCount",
      coalesce(sum(lines."sourceCostMinor") FILTER (WHERE ${vendor}), 0)::double precision AS "vendorSourceTotalMinor",
      coalesce(sum(lines."sourceCostMinor") FILTER (WHERE ${charge}), 0)::double precision AS "vendorSourceGrossTotalMinor",
      count(*) FILTER (WHERE ${vendor} AND lines."sourceCostMinor" IS NOT NULL)::int AS "vendorSourceCount",
      count(*) FILTER (WHERE ${vendor} AND lines."sourceCurrency" IS NOT NULL AND lines."sourceCostMinor" IS NULL)::int AS "vendorSourceUnpricedCount"
    FROM classified lines
    ${grouped ? sql`GROUP BY lines."purchaseId"` : sql.empty()}`;
};

const status = financialTransactionStatus.enum;

/**
 * An observed movement carries an amount even when the source supplies no
 * posting status. Keep it in the outstanding comparison without claiming
 * that it posted.
 */
export const outstandingSettlementSql = (value: SQLWrapper) =>
  sql`${value} IN (${sqlEnumList(financialTransactionStatus, [status.expected, status.observed, status.pending])})`;

const VENDOR_ROLE = expenseCreateInput.shape.economicRole.parse("vendor");
const SETTLEMENT_MISMATCH: DataCheck = "settlement_mismatch";

const settlementKindList = sqlEnumList(
  financialTransactionKind,
  purchaseSettlementKinds,
);
const VOID_STATUS_SQL = sqlEnumConstant(
  financialTransactionStatus,
  status.void,
);
const POSTED_STATUS_SQL = sqlEnumConstant(
  financialTransactionStatus,
  status.posted,
);

/**
 * A historical proof applies to the exact live allocation and retained source.
 * All three callers reject a broken allocation across the whole purchase
 * before using this proof, including any refund counted below.
 */
export const partialSettlementProofTotalSql = (
  allocationId: SQLWrapper,
  purchaseId: SQLWrapper,
  amountMinor: SQLWrapper,
  allocationUpdatedAt: SQLWrapper,
) => sql`(
  SELECT coalesce((
    SELECT sum(credit."amountMinor") / 100.0
    FROM "FinancialTransactionAllocation" credit
    JOIN "FinancialTransaction" refund ON refund.id = credit."transactionId"
    WHERE credit."purchaseId" = ${purchaseId} AND ${notDeleted("credit")} AND ${notDeleted("refund")}
      AND refund.status = ${POSTED_STATUS_SQL} AND refund.kind = ${financialTransactionKind.enum.refund}
      AND credit."amountMinor" < 0
      AND EXISTS (SELECT 1 FROM "Expense" returned WHERE returned."purchaseId" = credit."purchaseId"
        AND ${notDeleted("returned")} AND ${sql.raw(actualExpenseSql("returned"))}
        AND returned."bookingTransactionCode" = refund.shortcode AND returned."costMinor" = credit."amountMinor")
  ),0) + max((history.changes #>> '{allocationAdded,to,incurredTotalMinor}')::numeric / 100)
  FROM "AuditLog" history
  JOIN "SourceOrderObservation" proof_source
    ON proof_source.id::text = history.changes #>> '{allocationAdded,to,observationId}'
    AND proof_source."purchaseId" = history."entityId"
    AND proof_source.extraction->>'status' = ${"ready"}
    AND NOT (proof_source.extraction ? 'browserReviewHold')
  WHERE history."entityKind" = ${"purchase"} AND history."entityId" = ${purchaseId}
    AND history.changes #>> '{allocationAdded,to,allocationId}' = ${allocationId}::text
    AND history.changes #>> '{allocationAdded,to,amountMinor}' = ${amountMinor}::text
    AND history.changes #>> '{allocationAdded,to,incurredTotalMinor}' ~ '^[0-9]+$'
    AND ${allocationUpdatedAt} <= history."createdAt"
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_to_recordset(history.changes #> '{allocationAdded,to,lineAmounts}')
        AS billed(id uuid, "amountMinor" bigint)
      LEFT JOIN "Expense" booked
        ON booked.id = billed.id AND booked."purchaseId" = history."entityId"
        AND ${notDeleted("booked")} AND ${sql.raw(actualExpenseSql("booked"))}
      WHERE booked."costMinor" IS DISTINCT FROM billed."amountMinor"
    )
)`;

/**
 * Read expenses once, in minor units. A single broken allocation forces
 * mismatch, so its amount and proof cannot affect the partial verdict.
 */
const purchaseFinancialMismatchRaw = (purchaseId: SQL, acceptedLines?: SQL) => {
  return sql`
    coalesce((
      SELECT costs.priced AND (amounts.broken OR (
        amounts.projected <> costs.incurred
        AND NOT coalesce((
          amounts.proof * 100 = costs.incurred
          AND amounts.posted > 0 AND amounts.posted < costs.incurred
          AND amounts.projected BETWEEN amounts.posted AND costs.incurred
        ), false)
      ))
      FROM (
        SELECT count(*) FILTER (
                 WHERE ${blocksSettlementPricing(
                   {
                     id: sql`e.id`,
                     purchaseId: sql`e."purchaseId"`,
                     lineKind: sql`e."lineKind"`,
                     cost: sql`e."costMinor"`,
                   },
                   acceptedLines,
                 )}
               ) = 0 AS priced,
               coalesce(sum(e."costMinor"),0) AS incurred
        FROM "Expense" e
        WHERE e."purchaseId" = ${purchaseId} AND ${notDeleted("e")} AND ${sql.raw(actualExpenseSql("e"))}
      ) costs CROSS JOIN (
        SELECT
          bool_or(${allocationIntegrityDefectSql("ft")}) AS broken,
          sum(a."amountMinor") AS projected,
          sum(a."amountMinor") FILTER (WHERE ft.status = ${POSTED_STATUS_SQL}) AS posted,
          max(${partialSettlementProofTotalSql(sql`a.id`, sql`a."purchaseId"`, sql`a."amountMinor"`, sql`a."updatedAt"`)})
            FILTER (WHERE ft.status = ${POSTED_STATUS_SQL}) AS proof
        FROM "FinancialTransactionAllocation" a
        JOIN "FinancialTransaction" ft ON ft.id = a."transactionId"
        WHERE a."purchaseId" = ${purchaseId} AND ${notDeleted("a")}
          AND ${notDeleted("ft")} AND ft.kind IN (${settlementKindList})
          AND ft.status <> ${VOID_STATUS_SQL}
        HAVING count(*) > 0
      ) amounts
    ), false)`;
};

/**
 * The live actionable mismatch: current money, minus a member's durable
 * `settlement_mismatch` waiver. Detail reconciliation must not wait for a
 * quality refresh.
 */
export const purchaseFinancialMismatch = (
  purchaseId: SQL,
  acceptedLines?: SQL,
) => sql`
  (${purchaseFinancialMismatchRaw(purchaseId, acceptedLines)})
  AND NOT EXISTS (
    SELECT 1 FROM "DataException" exception
    WHERE exception."entityId" = ${purchaseId}
      AND exception."check" = ${sql.raw(`'${SETTLEMENT_MISMATCH}'`)}
  )`;

/**
 * The itemization verdict for one charge, as a correlated scalar over
 * `transactionIdRef` (the enclosing query's quoted transaction id, e.g.
 * `'"FinancialTransaction"."id"'`). Values mirror
 * `financialTransactionItemizationValues`.
 *
 * Verdicts are per allocated Purchase, then folded with `shared` first. A
 * charge that is one of several live settlement charges on a purchase
 * (installments, combined orders) is `shared` and is never compared with the
 * purchase's lines. Otherwise the charge is itemized only when every allocated
 * Purchase lists its goods (`purchaseListsItemsSql`: item lines, or allocation
 * slices with linked Products; unlinked goods are the products axis's gap);
 * one lump Purchase makes it a `lump`. An itemized one is compared through `purchaseFinancialMismatch`
 * so it agrees with the Problems worklist, including accepted exceptions.
 * Money stays `SUM(Expense.cost)`.
 */
export const financialTransactionItemizationSql = (
  transactionIdRef: string,
): SQL<FinancialTransactionItemization> => {
  const verdict = financialTransactionItemization.enum;
  const purchaseId = sql`iz_p.id`;
  const accepted = purchaseAcceptedReceiptCtes(
    (id) => sql`${id} = ${purchaseId}`,
  );
  // Both receipt itemization and unpriced settlement checks resolve the same
  // accepted observation and line choices for this Purchase.
  return sql<FinancialTransactionItemization>`(SELECT CASE min(iz.priority)
      WHEN 1 THEN ${verdict.shared}
      WHEN 2 THEN ${verdict.lump}
      WHEN 3 THEN ${verdict.itemized_mismatch}
      WHEN 4 THEN ${verdict.itemized_match}
      ELSE ${verdict.bare}
    END::text
    FROM (
      SELECT CASE
        WHEN EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" iz_o
          JOIN "FinancialTransaction" iz_ft ON iz_ft."id" = iz_o."transactionId"
          WHERE iz_o."purchaseId" = iz_p."id"
            AND iz_o."transactionId" <> ${sql.raw(transactionIdRef)}
            AND ${notDeleted("iz_o")}
            AND ${notDeleted("iz_ft")}
            AND iz_ft."kind" IN (${sql.raw(purchaseSettlementKinds.map((kind) => `'${kind}'`).join(", "))})
            AND iz_ft."status" <> ${financialTransactionStatus.enum.void}
        ) THEN 1
        ELSE (
          WITH ${accepted.ctes}
          SELECT CASE
            WHEN NOT ${purchaseListsItemsSql("iz_p", accepted)} THEN 2
            WHEN ${purchaseFinancialMismatch(purchaseId, accepted.lines)} THEN 3
            ELSE 4
          END
        )
      END AS priority
      FROM "FinancialTransactionAllocation" iz_a
      JOIN "Purchase" iz_p ON iz_p."id" = iz_a."purchaseId" AND ${notDeleted("iz_p")}
      WHERE iz_a."transactionId" = ${sql.raw(transactionIdRef)}
        AND ${notDeleted("iz_a")}
    ) iz)`;
};

/**
 * `kind = 'refund' AND status = 'posted'` — the atom behind every posted-refund
 * figure. It had been spelled out five times (two grouped scans, two correlated
 * scalars, one hand-written detector query), which is exactly the shape of
 * drift this file exists to prevent.
 *
 * **Liveness is the caller's**, because the two shapes handle it differently: a
 * grouped scan already filters `deletedAt` in its WHERE, so repeating it inside
 * a `FILTER (WHERE …)` would be noise, while a correlated scalar has no WHERE to
 * inherit and gets it from `postedRefundTotalSql` below.
 *
 * **Deliberately NOT account-liveness-filtered.** `loadPurchaseDataQualities`
 * used to compute its refund total through an INNER JOIN to a live
 * `FinancialAccount` while the other four spellings did not. A refund happened
 * regardless of whether its account row was later retired, so the join is wrong
 * here and the four unfiltered spellings were right. Invisible until now — there
 * are zero soft-deleted accounts in production — but it would have surfaced as
 * two purchase rows disagreeing about the same refund. Coverage is the opposite
 * case and keeps the join; see `settlementReferencePredicate`.
 */
export const postedRefundPredicate = (ftxAlias: string) =>
  `${ftxAlias}."kind" = 'refund' AND ${ftxAlias}."status" = 'posted'`;

/**
 * The posted-refund total for one Purchase, as a correlated scalar over
 * `purchaseId`, with the same contract: the enclosing query owns Purchase
 * liveness.
 */
/** Whether a posted, non-refund settling charge is allocated to the purchase. */
export const hasPostedSettlementCharge = (purchaseId: SQL) =>
  related(financialTransactionAllocation, (a) => eq(a.purchaseId, purchaseId))
    .where((a) =>
      related(financialTransaction, (ft) => eq(ft.id, a.transactionId))
        .where((ft) =>
          and(
            sql`${ft.kind} IN (${settlementKindList})`,
            sql`${ft.kind} <> ${financialTransactionKind.enum.refund}`,
            eq(ft.status, status.posted),
          ),
        )
        .exists(),
    )
    .exists();

export const postedRefundTotal = (purchaseId: SQL) =>
  related(financialTransactionAllocation, (a) => eq(a.purchaseId, purchaseId))
    .where((a) =>
      related(financialTransaction, (ft) => eq(ft.id, a.transactionId))
        .where((ft) =>
          and(
            eq(ft.kind, financialTransactionKind.enum.refund),
            eq(ft.status, status.posted),
          ),
        )
        .exists(),
    )
    .sum((a) => minorToDollarsSql(a.amountMinor, "numeric"));

/**
 * What makes a settlement row count as *evidence* for the
 * `settlement_reference` data-quality check: posted, of a settlement kind, and
 * carrying either a retained financial evidence alias or a cash account (cash leaves no
 * statement to reference, so the account itself is the evidence).
 *
 * **Account liveness belongs here**, unlike in `postedRefundPredicate` — the
 * rule literally reads `identity->>'kind'`, so it cannot be evaluated without a
 * live account row. Carrying it in the predicate (rather than on each caller's
 * join) is what lets the grouped scan LEFT JOIN — it needs unfiltered rows for
 * its refund sum — while still applying the liveness rule to coverage alone.
 */
export const settlementReferencePredicate = (
  ftxAlias: string,
  accountAlias: string,
) =>
  `${ftxAlias}."status" = 'posted'
     AND ${ftxAlias}."kind" IN (${purchaseSettlementKinds
       .map((kind) => `'${kind}'`)
       .join(", ")})
     AND ${liveAliasSqlText(accountAlias)}
     AND (
       EXISTS (
         SELECT 1 FROM "FinancialEvidenceAlias" settlement_ref
         WHERE settlement_ref."historicalTransactionId" = ${ftxAlias}."id"
           AND ${liveAliasSqlText("settlement_ref")}
       )
       -- includes-deleted: anchor event lifecycle uses retiredAt
       OR EXISTS (
         SELECT 1 FROM "SourceTransactionRecord" source_occurrence
         WHERE source_occurrence.id=source_occurrence."eventId" AND source_occurrence."retiredAt" IS NULL
           AND source_occurrence."acceptedTransactionId"=${ftxAlias}."id")
       OR ${accountAlias}."identity"->>'kind' = 'cash'
     )`;

export function hasExplainedPartialSettlement(
  incurredTotal: number,
  postedTotal: number,
  projectedTotal: number,
  proofTotal: number | null | undefined,
): boolean {
  if (proofTotal == null) return false;
  const incurred = cents(incurredTotal);
  const posted = cents(postedTotal);
  const projected = cents(projectedTotal);
  return (
    cents(proofTotal) === incurred &&
    posted > 0 &&
    posted < incurred &&
    projected >= posted &&
    projected <= incurred
  );
}

/**
 * Compute settlement status from already-aggregated live, non-void rows.
 * Purchase reads and Problems detection share this function so their
 * comparison total, cent rounding, status, and delta cannot drift.
 */
export function calculateFinancialReconciliation(
  input: FinancialReconciliationInput,
): FinancialReconciliationSummary {
  const settleableExpenseTotal = Number(input.settleableExpenseTotal);
  const transactionCount = Number(input.transactionCount);
  const postedTransactionCount = Number(input.postedTransactionCount);
  const outstandingTransactionCount = Number(input.outstandingTransactionCount);
  const postedTotal = Number(input.postedTotal);
  const projectedTotal = Number(input.projectedTotal);
  const postedRefundTotal = Number(input.postedRefundTotal);
  const priced = Number(input.settleableUnpricedExpenseCount) === 0;
  const verifiedPostedTotal = input.verifiedPostedTotal ?? postedTotal;
  const incurredMinor = cents(settleableExpenseTotal);
  const postedMinor = cents(verifiedPostedTotal);
  const expectedRemainder = priced ? (incurredMinor - postedMinor) / 100 : null;
  const broken =
    input.brokenAllocation || cents(verifiedPostedTotal) !== cents(postedTotal);
  const comparisonTotal = broken
    ? verifiedPostedTotal
    : outstandingTransactionCount > 0
      ? projectedTotal
      : postedTotal;
  const delta =
    priced && transactionCount > 0
      ? round2(comparisonTotal - settleableExpenseTotal)
      : null;
  const partlySettled = hasExplainedPartialSettlement(
    settleableExpenseTotal,
    verifiedPostedTotal,
    projectedTotal,
    input.partialProofTotal,
  );

  return {
    status: !priced
      ? "unknown"
      : transactionCount === 0
        ? incurredMinor === 0
          ? "unknown"
          : "pending"
        : broken
          ? "mismatch"
          : partlySettled
            ? "partly_settled"
            : cents(comparisonTotal) !== incurredMinor
              ? "mismatch"
              : outstandingTransactionCount > 0
                ? "pending"
                : "match",
    expectedRemainder,
    transactionCount,
    postedTransactionCount,
    outstandingTransactionCount,
    postedTotal,
    projectedTotal,
    postedRefundTotal,
    delta: delta === 0 ? 0 : delta,
  };
}
