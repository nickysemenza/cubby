import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import { supportedForeignCurrencies } from "@cubby/schemas/values/money";
import { sql, type SQL } from "drizzle-orm";

import {
  acceptedOrderLinesBoundToSql,
  acceptedOrderLinesSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";

/** Eligible original evidence, independent of its USD ledger valuation. */
export const foreignReceiptSourceSql = (
  extraction: SQL,
): SQL<boolean> => sql<boolean>`(
  ${extraction} #>> '{candidate,currency}' <> 'USD'
  AND ${extraction} #>> '{candidate,currency}' ~ '^[A-Z]{3}$'
  AND COALESCE(${extraction} #>> '{candidate,sourceEvent}', '') NOT IN (${mailEvent.enum.refunded}, ${mailEvent.enum.cancelled})
)`;

/** A USD order that printed its total and item names but no item prices. */
const unpricedItemizationSourceSql = (original: SQL): SQL<boolean> =>
  sql<boolean>`(${original} #>> '{extraction,status}' = ${"needs_review"}
  AND ${original} #>> '{extraction,reason}' = ${"unpriced_itemization"})`;

/**
 * Pricing protection follows immutable provenance, even after
 * moving/reclassifying the Expense: a foreign fiat receipt line, or an unpriced
 * itemization line whose money its aggregate Expense already carries.
 * Non-fiat loyalty/certificate units (e.g. airline upgrade certificates) are
 * not foreign fiat currencies and stay editable through normal USD pricing.
 */
export const foreignExpenseOriginSql = (expenseId: SQL): SQL<boolean> => {
  const currencies = supportedForeignCurrencies();
  const foreignCode =
    currencies.length > 0
      ? sql`(accepted.extraction #>> '{candidate,currency}') = ANY(${textArrayParam(currencies)})`
      : sql`(accepted.extraction #>> '{candidate,currency}' IS NOT NULL AND accepted.extraction #>> '{candidate,currency}' <> 'USD')`;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${acceptedOrderLinesSql} accepted WHERE accepted."expenseId"=${expenseId}
    AND (${foreignCode}
      OR ${unpricedItemizationSourceSql(sql`accepted."originalOrder"`)}))`;
};

type ExpenseLineRow = { id: SQL; purchaseId: SQL; lineKind: SQL };

/** One accepted line still bound to `row`'s Purchase, under its current line
 * role, whose provenance satisfies `source`: coverage follows accepted item
 * identity, not the Expense's mutable fields. */
const acceptedExpenseLineSql = (
  row: ExpenseLineRow,
  source: SQL<boolean>,
): SQL<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM ${acceptedOrderLinesBoundToSql((id) => sql`${id}=${row.purchaseId}`)} accepted WHERE accepted."expenseId"=${row.id}
  AND (accepted.extraction#>'{candidate,lines}')->accepted."lineIndex"->>${"lineKind"}=${row.lineKind}
  AND ${source})`;

const foreignReceiptLineSql = foreignReceiptSourceSql(sql`accepted.extraction`);

/** An unpriced itemization line whose money its Purchase's allocation
 * aggregate already carries at the printed grand total. */
const unpricedItemizationLineSql = (purchaseId: SQL): SQL<boolean> =>
  sql<boolean>`(${unpricedItemizationSourceSql(sql`accepted."originalOrder"`)}
  AND EXISTS(SELECT 1 FROM "Expense" carried WHERE carried."purchaseId"=${purchaseId} AND ${notDeleted("carried")}
    AND carried."lineBasis"=${sqlEnumConstant(expenseLineBasisSchema, expenseLineBasisSchema.enum.allocation)} AND carried."costMinor"::numeric=(accepted.extraction#>>'{candidate,printedGrandTotal}')::numeric*100))`;

/** A line stated in a foreign currency whose USD the FX layer has yet to supply. */
const awaitingFxExpenseSql = (id: SQL): SQL<boolean> =>
  sql<boolean>`EXISTS (SELECT 1 FROM "Expense" fx_line WHERE fx_line.id=${id} AND ${notDeleted("fx_line")} AND fx_line."sourceCurrency" IS NOT NULL)`;

/**
 * An item line with no USD cost whose money is accounted for elsewhere: a
 * foreign line awaiting its FX estimate (it carries its source amount), a
 * legacy foreign receipt line beside its USD settlement, or an unpriced
 * itemization line beside its printed-total aggregate. Sums and settlement
 * skip it rather than treat the Purchase as partly priced. Once the FX layer
 * values a foreign line its cost is set, and it is an ordinary priced line.
 * One accepted-line probe tests both provenances: two probes each expanded the
 * accepted-order projection, doubling every booking read that inlines this.
 */
export const unpricedForeignExpenseSql = (
  row: ExpenseLineRow & { cost: SQL },
): SQL<boolean> =>
  sql<boolean>`(${row.cost} IS NULL AND (${awaitingFxExpenseSql(row.id)} OR ${acceptedExpenseLineSql(row, sql<boolean>`(${foreignReceiptLineSql} OR ${unpricedItemizationLineSql(row.purchaseId)})`)}))`;
