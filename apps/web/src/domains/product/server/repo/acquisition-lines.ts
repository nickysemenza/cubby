import { serviceProductSqlText } from "~/domains/product/server/repo/service-category";
import { expensePackCountSql } from "~/server/db/computed/expense-aggregate-sql";
import { actualExpenseSql } from "~/server/db/helpers/predicates";
import { liveAliasSqlText } from "~/server/lib/live-row";

/**
 * Which Expense rows count as acquiring a Product: live, actual, positive
 * principal lines whose order was not cancelled. Every fragment reads the
 * Expense alias `kpe`. Pricing, the Purchased column and the date a kit's parts
 * are weighed at all use these, so they cannot disagree about which rows count.
 */
export const PRICING_PACK_COUNT = expensePackCountSql("kpe");

export const PRINCIPAL_PRODUCT_FACTS = `NOT ${serviceProductSqlText('kpe."productId"')}
     AND ${actualExpenseSql("kpe")}
     AND kpe."lineKind" = 'principal'
     AND NOT EXISTS (SELECT 1 FROM "Purchase" kpp WHERE kpp.id = kpe."purchaseId" AND ${liveAliasSqlText("kpp")} AND kpp."lifecycleDisposition" = 'cancelled')`;

export const ACTUAL_PRINCIPAL_PRODUCT_LINES = `${liveAliasSqlText("kpe")} AND ${PRINCIPAL_PRODUCT_FACTS}`;

export const PRICING_OWN_PREDICATES = `${ACTUAL_PRINCIPAL_PRODUCT_LINES}
     AND kpe."costMinor" > 0`;

/** Weighed acquisition lines: same own-line predicates, with a positive measured mass. */
export const PRICING_MEASURED_PREDICATES = `${PRICING_OWN_PREDICATES}
     AND kpe."productQuantityUnit" IS NOT NULL
     AND kpe."productQuantity" > 0`;
