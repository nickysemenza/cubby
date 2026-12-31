import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { type SQL, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";

/**
 * Shared SQL predicate for a live unmatched purchase charge: `kind = 'purchase'`,
 * status neither `void` nor `expected`, with no live Purchase allocation and no
 * live Expense booked via `bookingTransactionCode`.
 *
 * Accepts an unquoted table or alias identifier (e.g. `"t"` or
 * `"FinancialTransaction"`).
 */
export function unmatchedPurchaseChargeSql(
  transactionAlias = "FinancialTransaction",
): SQL<boolean> {
  const ref = sql.identifier(transactionAlias);
  return sql<boolean>`(
    ${notDeleted(transactionAlias)}
    AND ${ref}."kind" = ${financialTransactionKind.enum.purchase}
    AND ${ref}."status" NOT IN (${financialTransactionStatus.enum.void}, ${financialTransactionStatus.enum.expected})
    AND NOT EXISTS (
      SELECT 1
      FROM "FinancialTransactionAllocation" fta
      JOIN "Purchase" p ON p."id" = fta."purchaseId" AND ${notDeleted("p")}
      WHERE fta."transactionId" = ${ref}."id"
        AND ${notDeleted("fta")}
    )
    AND NOT EXISTS (
      SELECT 1
      FROM "Expense" exp
      WHERE exp."bookingTransactionCode" = ${ref}."shortcode"
        AND ${notDeleted("exp")}
    )
  )`;
}

/**
 * Member LedgerParty shortcode that owns the transaction's live
 * FinancialAccount, or NULL when the account has no live member owner.
 */
export function financialTransactionAccountOwnerSql(
  transactionAlias = "FinancialTransaction",
): SQL<string | null> {
  const ref = sql.identifier(transactionAlias);
  return sql<string | null>`(
    SELECT lp."shortcode"
    FROM "FinancialAccount" fa
    JOIN "LedgerParty" lp
      ON lp."id" = fa."ledgerPartyId"
      AND ${notDeleted("lp")}
      AND lp."kind" = ${ledgerPartyKind.enum.member}
    WHERE fa."id" = ${ref}."accountId"
      AND ${notDeleted("fa")}
  )`;
}

/** Set form `(id, value)` of {@link financialTransactionAccountOwnerSql} for list filters and facets. */
export const financialTransactionAccountOwnerSetSql = sql`
  SELECT charge."id", lp."shortcode" AS value
  FROM "FinancialTransaction" charge
  JOIN "FinancialAccount" fa
    ON fa."id" = charge."accountId"
    AND ${notDeleted("fa")}
  JOIN "LedgerParty" lp
    ON lp."id" = fa."ledgerPartyId"
    AND ${notDeleted("lp")}
    AND lp."kind" = ${ledgerPartyKind.enum.member}
`;
