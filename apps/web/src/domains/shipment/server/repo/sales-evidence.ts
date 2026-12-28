import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { type SQL, sql } from "drizzle-orm";

import { settlementTransactionSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import { notDeleted } from "~/server/db/helpers/predicates";

const vendor = expenseEconomicRoleSchema.enum.vendor;
const lineKind = expenseLineKindSchema.enum;
const disposition = purchaseLifecycleDisposition.enum;
const transactionKind = financialTransactionKind.enum;

export const bookedSaleExpenseSql = (alias: string) =>
  sql`(${notDeleted(alias)} AND NOT ${sql.identifier(alias)}.future
       AND ${sql.identifier(alias)}."economicRole" = ${vendor})`;

export const hasBookedSaleReversalSql = (expenseId: SQL) => sql`EXISTS (
  SELECT 1 FROM "Expense" reversal
  LEFT JOIN "Purchase" reversal_order ON reversal_order.id = reversal."purchaseId"
    AND ${notDeleted("reversal_order")}
  WHERE reversal."offsetsExpenseId" = ${expenseId}
    AND ${notDeleted("reversal")} AND NOT reversal.future
    AND (reversal."purchaseId" IS NULL
      OR reversal_order."lifecycleDisposition" <> ${disposition.cancelled})
)`;

// PostgreSQL's word boundaries keep "presale" and "resold" out. A generic
// listing or a price ("for sale", "sale price", "on sale") is not evidence.
const completedSale =
  "(^\\s*(sale\\s*:|sold(?!\\s+by\\M)\\s+)|\\s[-–—]\\s*sale\\s*$|\\msale\\s+[-–—]\\s*[^[:space:]]|\\s+(sold|selling)\\s*[.!]?\\s*$)";
const listing =
  "\\m(for sale|on sale|sale price|not sold|unsold|never sold)\\M";
const saleTerms =
  "\\m(no[ -]+(returns?|refunds?)([[:blank:]]*(/|and|or)[[:blank:]]*(returns?|refunds?))?|non[ -]?refundable|returns? (are )?not accepted|refunds? (are )?not (offered|available))\\M";
const otherCredit =
  "\\m(refund(s|ed)?|return(s|ed)?|chargeback|rebate|reimbursement|store credit|offset|write[ -]?off|discarded)\\M";

const matches = (field: SQL, pattern: string) =>
  sql`coalesce(${field} ~* ${pattern}, false)`;
const confirmsSale = (field: SQL) =>
  sql`(${matches(field, completedSale)} AND NOT ${matches(field, listing)})`;

/**
 * The booked item lines that establish a sale. Used by both the ledger and
 * outbound Member attribution. The optional scope keeps a detail read local.
 */
export const salePrincipalLinesSql = (purchaseId?: SQL) => sql`
  SELECT sale_line.id, sale_line."purchaseId", sale_line."productId",
    ${expensePackCount("sale_line")} AS quantity
  FROM "Expense" sale_line
  JOIN "Purchase" sale_order ON sale_order.id = sale_line."purchaseId"
  JOIN "Vendor" sale_vendor ON sale_vendor.id = sale_order."vendorId"
    AND ${notDeleted("sale_vendor")}
  CROSS JOIN LATERAL (
    SELECT
      bool_or(sale_payment.kind = ${transactionKind.income}) AS income,
      bool_or(sale_payment.kind = ${transactionKind.refund}) AS refund
    FROM "FinancialTransactionAllocation" sale_allocation
    JOIN "FinancialTransaction" sale_payment
      ON sale_payment.id = sale_allocation."transactionId"
    WHERE sale_allocation."purchaseId" = sale_order.id
      AND ${notDeleted("sale_allocation")} AND sale_allocation."amountMinor" < 0
      AND ${settlementTransactionSql(sql`sale_payment`)}
  ) settlement
  CROSS JOIN LATERAL (
    SELECT
      (${confirmsSale(sql`sale_line.name`)} OR ${confirmsSale(sql`sale_line.notes`)}) AS line_claim,
      (${confirmsSale(sql`sale_order."displayLabel"`)} OR ${confirmsSale(sql`sale_order.notes`)}) AS order_claim,
      concat_ws(chr(10), sale_line.name, sale_line.notes, sale_order."displayLabel", sale_order.notes) AS description
  ) evidence
  WHERE ${notDeleted("sale_order")}
    AND sale_order."lifecycleDisposition" = ${disposition.active}
    AND ${bookedSaleExpenseSql("sale_line")}
    AND sale_line."offsetsExpenseId" IS NULL
    AND sale_line."costMinor" < 0
    AND NOT ${hasBookedSaleReversalSql(sql`sale_line.id`)}
    ${purchaseId ? sql`AND sale_order.id = ${purchaseId}` : sql``}
    AND NOT ${matches(sql`regexp_replace(evidence.description, ${saleTerms}, ' ', 'gi')`, otherCredit)}
    AND (settlement.refund IS NOT TRUE OR settlement.income IS TRUE)
    AND (
      (sale_line."lineKind" = ${lineKind.principal}
        AND sale_line."productId" IS NOT NULL AND ${expensePackCount("sale_line")} < 0
        AND (evidence.line_claim OR evidence.order_claim
          OR (settlement.income AND NOT ${matches(sql`evidence.description`, listing)})))
      OR (
        -- Without a known exit, corroborate the sale wording with a linked payout.
        -- Legacy unclassified lines need their own wording to establish their role.
        ${expensePackCount("sale_line")} IS NULL AND settlement.income
        AND ((sale_line."lineKind" = ${lineKind.principal}
            AND (evidence.line_claim OR evidence.order_claim))
          OR (sale_line."lineKind" = ${lineKind.unclassified}
            AND evidence.line_claim))
      )
    )
    AND (
      SELECT sum(booked."costMinor") FROM "Expense" booked
      WHERE booked."purchaseId" = sale_order.id AND ${bookedSaleExpenseSql("booked")}
    ) < 0
`;
