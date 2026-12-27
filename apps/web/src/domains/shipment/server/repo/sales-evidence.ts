import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { type SQL, sql } from "drizzle-orm";

import { settlementTransactionSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { notDeleted } from "~/server/db/helpers/predicates";

const vendor = expenseEconomicRoleSchema.enum.vendor;
const principal = expenseLineKindSchema.enum.principal;

export const bookedSaleExpenseSql = (alias: string) =>
  sql`(${notDeleted(alias)} AND NOT ${sql.identifier(alias)}.future
       AND ${sql.identifier(alias)}."economicRole" = ${vendor})`;

// PostgreSQL's word boundaries keep "presale" and "resold" out. A generic
// listing or a price ("for sale", "sale price", "on sale") is not evidence.
const completedSale =
  "(^\\s*(sale\\s*:|sold\\s+)|\\s[-–—]\\s*sale\\s*$|\\msale\\s+[-–—]\\s*[^[:space:]]|\\s+(sold|selling)\\s*[.!]?\\s*$)";
const listing =
  "\\m(for sale|on sale|sale price|not sold|unsold|never sold)\\M";
const otherCredit =
  "\\m(refund(s|ed)?|return(s|ed)?|chargeback|rebate|reimbursement|store credit|offset|write[ -]?off|dispos(al|ed)|discard(ed)?)\\M";

const matches = (field: SQL, pattern: string) =>
  sql`coalesce(${field} ~* ${pattern}, false)`;
const confirmsSale = (field: SQL) =>
  sql`(${matches(field, completedSale)} AND NOT ${matches(field, listing)})`;

/**
 * The booked item lines that establish a sale. Used by both the ledger and
 * outbound Member attribution. The optional scope keeps a detail read local.
 */
export const salePrincipalLinesSql = (purchaseId?: SQL) => sql`
  SELECT sale_line.id, sale_line."purchaseId", sale_line."productId"
  FROM "Expense" sale_line
  JOIN "Purchase" sale_order ON sale_order.id = sale_line."purchaseId"
  JOIN "Vendor" sale_vendor ON sale_vendor.id = sale_order."vendorId"
    AND ${notDeleted("sale_vendor")}
  WHERE ${notDeleted("sale_order")}
    AND sale_order."lifecycleDisposition" = ${purchaseLifecycleDisposition.enum.active}
    AND ${bookedSaleExpenseSql("sale_line")}
    AND sale_line."lineKind" = ${principal}
    AND sale_line."offsetsExpenseId" IS NULL
    AND sale_line."costMinor" < 0 AND sale_line."productQuantity" < 0
    AND NOT EXISTS (
      SELECT 1 FROM "Expense" reversal
      WHERE reversal."offsetsExpenseId" = sale_line.id
        AND ${notDeleted("reversal")} AND NOT reversal.future
    )
    ${purchaseId ? sql`AND sale_order.id = ${purchaseId}` : sql``}
    AND NOT ${matches(sql`sale_line.name`, otherCredit)}
    AND NOT ${matches(sql`sale_line.notes`, otherCredit)}
    AND NOT ${matches(sql`sale_order."displayLabel"`, otherCredit)}
    AND NOT ${matches(sql`sale_order.notes`, otherCredit)}
    AND (
      ${confirmsSale(sql`sale_line.name`)}
      OR ${confirmsSale(sql`sale_line.notes`)}
      OR ${confirmsSale(sql`sale_order."displayLabel"`)}
      OR ${confirmsSale(sql`sale_order.notes`)}
      OR EXISTS (
        SELECT 1
        FROM "FinancialTransactionAllocation" sale_allocation
        JOIN "FinancialTransaction" sale_payment
          ON sale_payment.id = sale_allocation."transactionId"
          AND ${notDeleted("sale_payment")}
        WHERE sale_allocation."purchaseId" = sale_order.id
          AND ${notDeleted("sale_allocation")} AND sale_allocation."amountMinor" < 0
          AND ${settlementTransactionSql(sql`sale_payment`)}
          AND sale_payment.kind = ${financialTransactionKind.enum.income}
      )
    )
    AND (
      SELECT sum(booked."costMinor") FROM "Expense" booked
      WHERE booked."purchaseId" = sale_order.id AND ${bookedSaleExpenseSql("booked")}
    ) < 0
`;
