import type { DataCheck } from "@cubby/schemas/data-quality";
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
import { cents, round2 } from "@cubby/shared";
import {
  and,
  eq,
  isNotNull,
  isNull,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";

import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { notDeleted } from "~/server/db/helpers/predicates";
import { related } from "~/server/db/helpers/related";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { purchaseListsItemsSql } from "~/server/domains/purchase/repo/purchase-evidence-policy";
import type { PurchaseFinancialAggregate } from "~/server/domains/purchase/repo/purchase-financial-aggregates";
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
  /**
   * The **incurred** expense total — `future: true` rows excluded.
   *
   * Deliberately not the Purchase's displayed `expenseTotal`, and named apart
   * from it so a caller can't pass the wrong one by habit. A planned expense
   * has not happened yet, so no settlement evidence for it can exist; counting
   * it here makes the comparison unsatisfiable and reports a mismatch for a
   * purchase that is behaving exactly as intended. That is not hypothetical —
   * an 11-payment venue contract with 3 posted payments read as a $107,982
   * mismatch until this excluded the 8 planned ones.
   *
   * Note the pre-existing `transactionCount > 0` guard below hides this on the
   * common shape: a purchase whose payments are ALL still planned has no
   * transactions at all, so it lands in `unknown` and never surfaced the bug.
   * It only appears once some payments have settled and some have not.
   *
   * ONE ASYMMETRY TO KNOW ABOUT. This excludes planned spend from the expense
   * side, but `projectedTotal` on the settlement side includes expected,
   * observed and pending transactions. So a payment recorded BOTH as a
   * `future` Expense
   * AND as an outstanding FinancialTransaction would be dropped from one side
   * and kept on the other, and report a mismatch of its own amount. No purchase
   * does that today (checked: zero), and the schedule here is modelled purely
   * as future Expenses. If it ever starts happening, make the two sides
   * consistent — do not "fix" it by counting planned spend again, which is the
   * unsatisfiable comparison this exists to remove.
   */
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

export const settleableExpenseTotal = (purchaseId: SQL) =>
  incurredExpenses(purchaseId).sum((e) => vendorExpenseCost(e.cost));

export const settleableUnpricedExpenseCount = (purchaseId: SQL) =>
  incurredExpenses(purchaseId)
    .where((e) => isNull(e.cost))
    .count();

/** Vendor paperwork excludes household reimbursements; spend and settlement
 * continue to include every incurred Expense, including those credits. */
const vendorExpenses = (purchaseId: SQL) =>
  related(expense, (e) => eq(e.purchaseId, purchaseId)).where(
    (e) =>
      sql`${e.economicRole} = ${sqlEnumConstant(expenseCreateInput.shape.economicRole.unwrap(), VENDOR_ROLE)}`,
  );

export const vendorExpenseTotal = (purchaseId: SQL) =>
  vendorExpenses(purchaseId).sum((e) => vendorExpenseCost(e.cost));

export const vendorExpenseCount = (purchaseId: SQL) =>
  vendorExpenses(purchaseId).count();

export const vendorUnpricedExpenseCount = (purchaseId: SQL) =>
  vendorExpenses(purchaseId)
    .where((e) => isNull(e.cost))
    .count();

/** Source-currency minor units across the vendor lines that carry one. */
export const vendorSourceExpenseTotalMinor = (purchaseId: SQL) =>
  vendorExpenses(purchaseId)
    .where((e) => isNotNull(e.sourceCostMinor))
    .sum((e) => sql`${e.sourceCostMinor}`);

export const vendorSourceExpenseCount = (purchaseId: SQL) =>
  vendorExpenses(purchaseId)
    .where((e) => isNotNull(e.sourceCostMinor))
    .count();

/** Vendor lines stated in a foreign currency whose source cost is unknown. */
export const vendorSourceUnpricedExpenseCount = (purchaseId: SQL) =>
  vendorExpenses(purchaseId)
    .where((e) => and(isNotNull(e.sourceCurrency), isNull(e.sourceCostMinor)))
    .count();

/**
 * One scan when a verdict needs the total and both line counts together, plus
 * the source-currency total and counts a foreign purchase reconciles by.
 */
export const vendorExpenseAggregate = (purchaseId: SQL) =>
  vendorExpenses(purchaseId).aggregate(
    (
      e,
    ) => sql`COALESCE(sum(${vendorExpenseCost(e.cost)}), 0)::double precision AS total,
    count(*)::int AS "expenseCount",
    count(*) FILTER (WHERE ${e.cost} IS NULL)::int AS "unpricedCount",
    COALESCE(sum(${e.sourceCostMinor}) FILTER (WHERE ${e.sourceCostMinor} IS NOT NULL), 0)::bigint AS "sourceTotalMinor",
    count(*) FILTER (WHERE ${e.sourceCostMinor} IS NOT NULL)::int AS "sourceExpenseCount",
    count(*) FILTER (WHERE ${e.sourceCurrency} IS NOT NULL AND ${e.sourceCostMinor} IS NULL)::int AS "sourceUnpricedCount"`,
  );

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

/** Compare projected allocations while settlement is outstanding. */
const purchaseFinancialComparisonTotal = (purchaseId: SQL) =>
  sql`(CASE WHEN EXISTS (
    SELECT 1
    FROM "FinancialTransactionAllocation" a
    JOIN "FinancialTransaction" ft ON ft."id" = a."transactionId"
    WHERE a."purchaseId" = ${purchaseId} AND ${notDeleted("a")}
      AND ${notDeleted("ft")} AND ft."kind" IN (${settlementKindList})
      AND ${outstandingSettlementSql(sql`ft."status"`)}
  ) THEN (
    SELECT COALESCE(sum((${minorToDollarsSql(sql`a."amountMinor"`, "numeric")})), 0)::double precision FROM "FinancialTransactionAllocation" a
    JOIN "FinancialTransaction" ft ON ft."id" = a."transactionId"
    WHERE a."purchaseId" = ${purchaseId} AND ${notDeleted("a")}
      AND ${notDeleted("ft")} AND ft."kind" IN (${settlementKindList})
      AND ft."status" <> ${VOID_STATUS_SQL}
  ) ELSE (
    SELECT COALESCE(sum((${minorToDollarsSql(sql`a."amountMinor"`, "numeric")})), 0)::double precision FROM "FinancialTransactionAllocation" a
    JOIN "FinancialTransaction" ft ON ft."id" = a."transactionId"
    WHERE a."purchaseId" = ${purchaseId} AND ${notDeleted("a")}
      AND ${notDeleted("ft")} AND ft."kind" IN (${settlementKindList})
      AND ft."status" = ${POSTED_STATUS_SQL}
  ) END)`;

/**
 * Correlated SQL form of `calculateFinancialReconciliation(...).status ===
 * "mismatch"`, before a reasoned `settlement_mismatch` exception is applied.
 * The raw verdict remains available to data quality and detail reads: accepting
 * a documented discrepancy must not falsify the actual bank/ledger delta.
 */
const purchaseFinancialMismatchRaw = (purchaseId: SQL) => sql`
  ${settleableUnpricedExpenseCount(purchaseId)} = 0
  AND EXISTS (
    SELECT 1
    FROM "FinancialTransactionAllocation" a
    JOIN "FinancialTransaction" ft ON ft."id" = a."transactionId"
    WHERE a."purchaseId" = ${purchaseId}
      AND ${notDeleted("a")}
      AND ${notDeleted("ft")}
      AND ft."kind" IN (${settlementKindList})
      AND ft."status" <> ${VOID_STATUS_SQL}
  )
  AND floor(${purchaseFinancialComparisonTotal(purchaseId)} * 100 + 0.5)
    IS DISTINCT FROM floor((${settleableExpenseTotal(purchaseId)}) * 100 + 0.5)`;

/**
 * The live actionable mismatch: current money, minus a member's durable
 * `settlement_mismatch` waiver. Detail reconciliation must not wait for a
 * quality refresh.
 */
export const purchaseFinancialMismatch = (purchaseId: SQL) => sql`
  (${purchaseFinancialMismatchRaw(purchaseId)})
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
 * one lump Purchase makes it a `lump`. An itemized one is compared through `purchaseFinancialMismatchSql`
 * so it agrees with the Problems worklist, including accepted exceptions.
 * Money stays `SUM(Expense.cost)`.
 */
export const financialTransactionItemizationSql = (
  transactionIdRef: string,
): SQL<FinancialTransactionItemization> => {
  const verdict = financialTransactionItemization.enum;
  return sql<FinancialTransactionItemization>`(SELECT CASE
      WHEN count(*) = 0 THEN ${verdict.bare}
      WHEN bool_or(iz.shared) THEN ${verdict.shared}
      WHEN NOT bool_and(iz.itemized) THEN ${verdict.lump}
      WHEN bool_or(iz.mismatch) THEN ${verdict.itemized_mismatch}
      ELSE ${verdict.itemized_match}
    END::text
    FROM (
      SELECT
        EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" iz_o
          JOIN "FinancialTransaction" iz_ft ON iz_ft."id" = iz_o."transactionId"
          WHERE iz_o."purchaseId" = iz_p."id"
            AND iz_o."transactionId" <> ${sql.raw(transactionIdRef)}
            AND ${notDeleted("iz_o")}
            AND ${notDeleted("iz_ft")}
            AND iz_ft."kind" IN (${sql.raw(purchaseSettlementKinds.map((kind) => `'${kind}'`).join(", "))})
            AND iz_ft."status" <> ${financialTransactionStatus.enum.void}
        ) AS shared,
        ${purchaseListsItemsSql("iz_p")} AS itemized,
        COALESCE(${purchaseFinancialMismatch(sql`iz_p."id"`)}, false) AS mismatch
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
  const comparable =
    Number(input.settleableUnpricedExpenseCount) === 0 && transactionCount > 0;
  const comparisonTotal =
    outstandingTransactionCount > 0 ? projectedTotal : postedTotal;
  const rawDelta = comparable
    ? round2(comparisonTotal - settleableExpenseTotal)
    : null;
  const delta = rawDelta === 0 ? 0 : rawDelta;

  return {
    status: !comparable
      ? "unknown"
      : outstandingTransactionCount > 0 &&
          cents(projectedTotal) === cents(settleableExpenseTotal)
        ? "pending"
        : outstandingTransactionCount === 0 &&
            cents(postedTotal) === cents(settleableExpenseTotal)
          ? "match"
          : "mismatch",
    transactionCount,
    postedTransactionCount,
    outstandingTransactionCount,
    postedTotal,
    projectedTotal,
    postedRefundTotal,
    delta,
  };
}
